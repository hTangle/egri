import { execFile } from 'node:child_process'
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import { ensure } from '../hub.ts'
import { inspectCodex } from './inspect-codex.ts'
import { agentEnv } from './execute.ts'
import { obj, str } from './protocol.ts'
import { credential } from './steps.ts'
import { openCodeApi } from './opencode-api.ts'
import type { Target } from './history/types.ts'
import type { NativeExtension } from '../../shared.ts'

const safe = /^[\p{L}\p{N}_][\p{L}\p{N}_.:-]{0,119}$/u
const rows = (v: unknown) => (Array.isArray(v) ? v.map(obj) : [])
const home = () => process.env.CODEX_HOME || join(homedir(), '.codex')
const promptDir = () => join(home(), 'prompts')

// Codex app-server has no terminal slash parser. Only preview a named user prompt;
// never run shell substitutions or send the template before the owner edits the draft.
export async function codexPrompt(name: string) {
  const path = join(promptDir(), name + '.md')
  ensure(safe.test(name) && (await realpath(path).catch(() => null)) === path, '未找到用户命令', 404)
  const stat = await lstat(path)
  ensure(stat.isFile() && stat.size <= 32768, '仅支持 32 KiB 内的命令模板')
  const text = (await readFile(path, 'utf8')).replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '').trim()
  ensure(text && !text.includes('\0') && !credential.test(text), '模板为空或可能含敏感内容')
  return { text }
}

async function names(dir: string, skills = false) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  if (!skills)
    return entries.filter((e) => e.isFile() && e.name.endsWith('.md')).map((e) => e.name.slice(0, -3))
  const found: string[] = []
  for (const e of entries) {
    if (!safe.test(e.name) || (!e.isDirectory() && !e.isSymbolicLink())) continue
    const file = await stat(join(dir, e.name, 'SKILL.md')).catch(() => undefined)
    if (file?.isFile()) found.push(e.name)
  }
  return found
}

export async function extensions(target: Target, model: string, guard: () => void, live: string[] = []) {
  const { agent, file, directory: cwd } = target
  const env = { ...agentEnv(process.env), PWD: cwd }
  const catalog = new Map<string, NativeExtension>()
  const notes = new Set<string>()
  function add(kind: NativeExtension['kind'], name: string, via: string, insert?: string, server?: string) {
    if (
      !safe.test(name) ||
      credential.test(name) ||
      (server && (!safe.test(server) || credential.test(server)))
    )
      return
    catalog.set([kind, server, name].join('/'), { kind, name, via, insert, server })
  }
  const command = (name: string, via: string) => add('command', name, via, '/' + name)
  function mcp(server: string, status: string, tools: string[]) {
    const connected = status === 'connected'
    const enabled = connected || status === 'configured'
    const via = connected
      ? '已连接'
      : enabled
        ? '已配置，连接待确认'
        : status === 'disabled'
          ? '已停用'
          : '未连接或未授权'
    const toolNames = tools.filter((t) => safe.test(t))
    if (!toolNames.length)
      add(
        'mcp',
        server,
        via,
        enabled ? '请调用 MCP 服务 ' + server + ' 完成以下任务，无法调用时请说明原因。' : undefined,
      )
    for (const tool of toolNames) {
      const ref = agent === 'claude' ? 'mcp__' + server + '__' + tool : tool
      add(
        'mcp',
        tool,
        via,
        enabled ? '请调用 MCP 服务 ' + server + ' 的 ' + ref + ' 工具，无法调用时请说明原因。' : undefined,
        server,
      )
    }
  }
  guard()
  if (agent === 'claude') {
    const { query } = await import('@anthropic-ai/claude-agent-sdk')
    guard()
    let stop!: () => void
    const wait = new Promise<void>((resolve) => (stop = resolve))
    const abortController = new AbortController()
    const q = query({
      prompt: (async function* () {
        await wait
      })(),
      options: {
        cwd,
        pathToClaudeCodeExecutable: file,
        model: model || undefined,
        env,
        abortController,
        persistSession: false,
        settingSources: ['user', 'project', 'local'],
      },
    })
    const timer = setTimeout(() => abortController.abort(), 18000)
    try {
      const commands = await q.supportedCommands()
      const skills = new Set(
        (await q.reloadSkills().catch(() => ({ skills: [] }))).skills.map((s) => s.name),
      )
      if (!skills.size) {
        for (const root of [
          process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
          join(cwd, '.claude'),
        ])
          for (const name of await names(join(root, 'skills'), true)) skills.add(name)
      }
      for (const c of commands) {
        if (c.name.startsWith('__')) continue
        const runnable =
          !c.builtin ||
          skills.has(c.name) ||
          ['compact', 'plan', 'review', 'init', 'context', 'usage'].includes(c.name)
        add(
          'command',
          c.name,
          runnable ? 'Claude Code' : '仅 CLI 交互界面',
          runnable ? '/' + c.name : undefined,
        )
        if (skills.has(c.name)) add('skill', c.name, 'Claude Code', '/' + c.name)
      }
      let servers = await q.mcpServerStatus()
      for (let n = 0; n < 6 && servers.some((s) => s.status === 'pending'); n++) {
        guard()
        await sleep(350)
        servers = await q.mcpServerStatus()
      }
      for (const s of servers) mcp(s.name, s.status, s.tools?.map((t) => t.name) ?? [])
    } finally {
      clearTimeout(timer)
      stop()
      q.close()
    }
  } else if (agent === 'codex') {
    await inspectCodex(target, async (call) => {
      const skills = await call('skills/list', { cwds: [cwd], forceReload: true })
      for (const entry of rows(skills.data)) {
        if (entry.cwd !== cwd) continue
        if (rows(entry.errors).length) notes.add('部分技能加载失败，请检查 SKILL.md。')
        for (const skill of rows(entry.skills)) {
          const name = str(skill.name)
          add(
            'skill',
            name,
            skill.enabled === false ? '已停用' : 'Codex',
            skill.enabled === false ? undefined : '$' + name,
          )
        }
      }
      const seen = new Set<string>()
      let cursor = ''
      do {
        guard()
        const page = await call('mcpServerStatus/list', { limit: 100, cursor: cursor || undefined })
        for (const server of rows(page.data)) {
          const tools = Object.keys(obj(server.tools))
          mcp(str(server.name), tools.length ? 'connected' : 'unknown', tools)
        }
        cursor = str(page.nextCursor)
        if (seen.has(cursor)) break
        seen.add(cursor)
      } while (cursor)
    }).catch(() => notes.add('Codex 未返回完整清单，请检查 app-server 和登录状态。'))
    for (const name of await names(promptDir()))
      add('command', 'prompts:' + name, '用户模板 · 展开到草稿', '/prompts:' + name)
    notes.add(
      'Codex 使用 $技能名。/prompts: 展开为可编辑模板，参数请在发送前填写。终端专属指令不在此执行。',
    )
  } else {
    // v2 standalone queries may return an empty catalog during startup. Retain names
    // from the native configuration and reconcile with ACP announcements when present.
    const skills = new Set<string>()
    const cmd = new Set<string>()
    const fallbackSkills = new Set<string>()
    const probe = async () => {
      const { stdout } = await promisify(execFile)(file, ['debug', 'config', '--standalone'], {
        cwd,
        env,
        timeout: 15000,
        maxBuffer: 4194304,
      })
      for (const root of [homedir(), cwd])
        for (const source of ['.agents', '.claude'])
          for (const key of await names(join(root, source, 'skills'), true)) fallbackSkills.add(key)
      for (const layer of rows(JSON.parse(stdout))) {
        const info = obj(layer.info)
        const servers = obj(obj(info.mcp).servers)
        for (const [key, value] of Object.entries(servers))
          mcp(key, obj(value).disabled ? 'disabled' : 'configured', [])
        for (const key of Object.keys(obj(info.commands))) cmd.add(key)
        if (layer.type !== 'directory' || !str(layer.path)) continue
        for (const root of ['skills', 'skill'])
          for (const key of await names(join(str(layer.path), root), true)) skills.add(key)
        for (const root of ['commands', 'command'])
          for (const key of await names(join(str(layer.path), root))) cmd.add(key)
      }
    }
    const [config, s, c, m] = await Promise.allSettled([
      probe(),
      ...['skill', 'command', 'mcp'].map((k) => openCodeApi(target, '/api/' + k)),
    ])
    if ([config, s, c, m].some((r) => r.status === 'rejected'))
      notes.add('当前版本只返回了部分清单，请核对 OpenCode v2 本地接口。')
    if (s.status === 'fulfilled')
      for (const skill of rows(s.value)) skills.add(str(skill.id) || str(skill.name))
    if (c.status === 'fulfilled') for (const item of rows(c.value)) cmd.add(str(item.name))
    if (m.status === 'fulfilled')
      for (const item of rows(m.value))
        mcp(str(item.name), str(obj(item.status).status), Object.keys(obj(item.tools)))
    for (const key of fallbackSkills)
      if (!skills.has(key))
        add('skill', key, '本地目录 · 待 CLI 确认', '使用 ' + key + ' 技能完成以下任务。')
    for (const key of skills) add('skill', key, 'OpenCode', '使用 ' + key + ' 技能完成以下任务。')
    for (const key of cmd) command(key, 'OpenCode')
    for (const key of live) command(key, '本会话 ACP')
    notes.add('OpenCode 部分版本仅报告 MCP 服务名，具体工具由 Agent 在会话中发现。')
  }
  guard()
  return { items: [...catalog.values()], notes: [...notes] }
}
