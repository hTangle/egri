import { projectToolNames } from './project-tools.ts'
import { safeContent, admissible, readSnapshot } from './assistant-content.ts'
import { environmentPlugin } from './integration-plugins.ts'
import { mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { assistantActions, assistantToolDefaults, type AssistantTools } from '../shared.ts'
import { displayQuery, redactText } from './assistant-query.ts'

export type SkillSet = {
  directory: string
  names: Set<string>
  roots: string[]
  env: Record<string, string>
  environmentSkill?: string
}

async function config(file: string) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return {}
  }
}

function providerSettings(values: Record<string, unknown>) {
  const env: Record<string, string> = {}
  // --setting-sources '' excludes user hooks and project commands. Keep provider
  // settings in the child environment only, never in argv or the plugin.
  for (const [key, value] of Object.entries(values))
    if (
      typeof value === 'string' &&
      /^(?:ANTHROPIC_(?:API_KEY|AUTH_TOKEN|BASE_URL|MODEL|DEFAULT_\w+_MODEL|SMALL_FAST_MODEL)|CLAUDE_CODE_(?:OAUTH_TOKEN|MAX_OUTPUT_TOKENS|MAX_CONTEXT_TOKENS|MODEL_CAPABILITIES|DISABLE_NONESSENTIAL_TRAFFIC|ATTRIBUTION_HEADER))$/.test(
        key,
      )
    )
      env[key] = value
  return env
}

// Keep credentials with their intended provider, including when the terminal
// running Egri exports a different endpoint from Claude's own settings.
function scopedShell(settings: Record<string, string>, shell: NodeJS.ProcessEnv) {
  const env = { ...shell }
  const auth = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']
  const conflict = env.ANTHROPIC_BASE_URL && settings.ANTHROPIC_BASE_URL !== env.ANTHROPIC_BASE_URL
  if (conflict && (settings.ANTHROPIC_BASE_URL || auth.some((key) => settings[key]))) {
    for (const key of Object.keys(env)) {
      if (key.startsWith('ANTHROPIC_') || auth.includes(key)) delete env[key]
    }
  }
  return env
}

export function assistantEnv(settings: Record<string, string>, shell: NodeJS.ProcessEnv) {
  return { ...settings, ...scopedShell(settings, shell) }
}

export async function privateClaudeEnv(shell: NodeJS.ProcessEnv, reviewModel?: string) {
  const settings = await config(join(homedir(), '.claude', 'settings.json'))
  if (reviewModel) {
    const env = assistantEnv(providerSettings(settings?.env ?? {}), shell)
    for (const name of [
      'DEFAULT_HAIKU_MODEL',
      'DEFAULT_SONNET_MODEL',
      'DEFAULT_OPUS_MODEL',
      'SMALL_FAST_MODEL',
    ])
      env['ANTHROPIC_' + name] = reviewModel
    return env
  }
  // The coding CLI already reads the user's settings. Never copy its secrets
  // into the shell used for the task.
  return scopedShell(providerSettings(settings?.env ?? {}), shell)
}

export async function skillSources(home: string) {
  const claude = join(home, '.claude')
  const settings = await config(join(claude, 'settings.json'))
  const env = providerSettings(settings?.env ?? {})
  const dirs = ['.claude', '.agents', '.codex'].map((parent) => join(home, parent, 'skills'))
  const installed = await config(join(claude, 'plugins/installed_plugins.json'))
  for (const [name, enabled] of Object.entries(settings?.enabledPlugins ?? {})) {
    if (enabled !== true) continue
    const items = installed?.plugins?.[name]
    if (!Array.isArray(items)) continue
    const path = items.find((item) => item?.scope === 'user')?.installPath
    if (typeof path !== 'string') continue
    const cache = join(claude, 'plugins/cache')
    const origin = await realpath(resolve(path)).catch(() => undefined)
    const canonical = await realpath(cache).catch(() => undefined)
    if (origin && canonical && origin.startsWith(canonical + '/')) dirs.push(join(origin, 'skills'))
  }
  return { dirs, env }
}

// Claude expands inline shell syntax before the model sees a skill. Publish
// only inert Markdown and a description, never hooks, tool grants or a fork.
export function inert(value: string, limit?: number) {
  return displayQuery(value, limit).replace(/!(?=\s*[`$])|(?<=`{3})!/g, '！')
}

export const reservedSkills = [
  ...assistantActions,
  'readonly_bash',
  ...projectToolNames,
  'environment_status',
  'group_environment',
  'egri_repository',
  'egri_schedule',
  'egri_dispatch',
]

export function parseSkill(raw: string) {
  const header = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(raw)
  const meta = header?.[1] ?? ''
  if (/^disable-model-invocation:\s*["']?true/im.test(meta)) return
  const body = raw.slice(header?.[0].length ?? 0).trim()
  const desc = /^description:[ \t]*(.*(?:\r?\n[ \t]+.*)*)/im.exec(meta)?.[1] || body.split('\n')[0]
  return {
    body,
    description: inert(
      desc
        .replace(/^[>|'"]+|['"]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim(),
    ).slice(0, 640),
  }
}

// The owner's capability page runs exactly the same discovery without staging
// scripts, loading a CLI, or returning any local paths or skill text.
export async function discoverSkills(
  home: string,
  dirs: string[],
  visit?: (name: string, root: string, body: string, description: string) => Promise<void>,
  environmentOnly = false,
) {
  const names = new Set<string>()
  const seen = new Set(reservedSkills)
  let environmentSkill: string | undefined
  for (const dir of dirs) {
    const entries = environmentOnly
      ? environmentPlugin
        ? [environmentPlugin.skill]
        : []
      : await readdir(dir).catch(() => [])
    for (const name of entries) {
      if (!/^[\w-]{1,96}$/.test(name) || seen.has(name.toLowerCase())) continue
      const file = join(dir, name, 'SKILL.md')
      const root = await realpath(join(dir, name)).catch(() => undefined)
      if (
        !root ||
        !admissible(root, true, dir === dirs[0] && name === environmentPlugin?.skill ? name : undefined) ||
        root === home ||
        dirname(root) === '/' ||
        (await realpath(file).catch(() => undefined)) !== join(root, 'SKILL.md')
      )
        continue
      seen.add(name.toLowerCase())
      const raw = await readSnapshot(join(root, 'SKILL.md'), 256000).catch(() => undefined)
      if (!raw?.trim() || !(await safeContent(redactText(raw)))) continue
      const parsed = parseSkill(raw)
      if (!parsed) continue
      // The original skill also documents credential reads and unrestricted SSH.
      // Only expose its constrained entry on an explicitly authorized turn.
      if (environmentPlugin && name.toLowerCase() === environmentPlugin.skill) {
        const script = join(root, 'scripts', environmentPlugin.script)
        if (
          dir === dirs[0] &&
          name === environmentPlugin.skill &&
          (await realpath(script).catch(() => undefined)) === script &&
          (await stat(script).catch(() => undefined))?.isFile()
        )
          environmentSkill = root
        continue
      }
      await visit?.(name, root, parsed.body, parsed.description || name)
      names.add(name)
    }
  }
  return { names, environmentSkill }
}
export async function stageSkills(
  cwd: string,
  home = homedir(),
  dispatchOnly = false,
  permissions: AssistantTools = assistantToolDefaults,
): Promise<SkillSet> {
  const { dirs, env } = await skillSources(home)
  const directory = join(cwd, 'local-skills')
  await mkdir(join(directory, '.claude-plugin'), { recursive: true })
  await writeFile(join(directory, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'local' }))
  const roots = new Map<string, string>()
  const { names, environmentSkill } = await discoverSkills(
    home,
    dispatchOnly ? [] : permissions.skills ? dirs : permissions.environment ? dirs.slice(0, 1) : [],
    async (name, root, body, description) => {
      if (!permissions.skills) return
      const dest = join(directory, 'skills', name)
      await mkdir(dest, { recursive: true })
      const variable = roots.get(root) ?? '$EGRI_SKILL_' + (roots.size + 1)
      roots.set(root, variable)
      const content = inert(body)
        .replaceAll('${CLAUDE_SKILL_DIR}', () => variable)
        .replaceAll(root, () => variable)
      await writeFile(
        join(dest, 'SKILL.md'),
        [
          '---',
          'description: ' + JSON.stringify(description.replaceAll(root, () => variable)),
          '---',
          !permissions.bash
            ? '本轮只允许阅读这份技能说明，不能执行脚本或访问目录。'
            : '仅使用本轮提供的只读工具。脚本和参考文件的目录变量为 ' +
              JSON.stringify(variable) +
              '，调用 Skill local:readonly_bash，args 传纯命令，读取文件或执行脚本。禁止写入、外发及登录远端。',
          content,
        ].join('\n'),
      )
    },
    !permissions.skills,
  )
  return {
    directory,
    names: permissions.skills ? names : new Set<string>(),
    roots: permissions.bash ? [...roots.keys()] : [],
    env,
    environmentSkill: permissions.environment ? environmentSkill : undefined,
  }
}
