import { ClaudeMeter, claudeUsage } from './runtime/usage.ts'
import { installActions, skillPermission } from './assistant-skill-control.ts'
import { assistantEnv } from './assistant-skills.ts'
import { groupEnv, groupSkillPermission, type GroupAccess } from './group-skills.ts'
import type { assistantReads } from './assistant-reads.ts'
import { failedToolReply } from './tool-reply.ts'
import type { ScheduleTool } from './runtime/schedule-tool.ts'
import { validBotModel } from './model-id.ts'
import { claudeContent } from './vision.ts'
import { execFileSync, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createPatch } from 'diff'
import { defaults, effortNames, fallback, modelPattern, retryingModel, limitedModel } from '../shared.ts'
import type { Job, Result, Change, Agent, Catalog, Level, ModelChoice } from '../shared.ts'

// Neither the hub API key nor connector settings should be inherited by a CLI.
export function cliEnv() {
  const keep = [
    'PATH',
    'HOME',
    'LANG',
    'TMPDIR',
    'USER',
    'SHELL',
    'CODEX_HOME',
    'OPENAI_API_KEY',
    'OPENAI_BASE_URL',
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_BASE_URL',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'HTTPS_PROXY',
    'HTTP_PROXY',
    'NO_PROXY',
  ]
  return Object.fromEntries(keep.filter((k) => process.env[k]).map((k) => [k, process.env[k]]))
}
export function bundledCodexModels(json: string): ModelChoice[] {
  const choices: ModelChoice[] = []
  for (const model of JSON.parse(json).models) {
    if (model.visibility !== 'list' || typeof model.slug !== 'string' || !modelPattern.test(model.slug))
      continue
    const efforts: Level[] = []
    for (const { effort } of model.supported_reasoning_levels ?? []) {
      if (effort !== 'default' && Object.hasOwn(effortNames, effort) && !efforts.includes(effort))
        efforts.push(effort)
    }
    choices.push({ id: model.slug, efforts })
  }
  return choices.slice(0, 100)
}
// Only advertise IDs and supported effort levels. Never transmit raw CLI metadata.
export function discoverModels(agents: Agent[]): Catalog {
  const catalog: Catalog = {}
  for (const agent of agents) {
    let choices = fallback[agent]
    try {
      const output = execFileSync(
        agent,
        agent === 'codex' ? ['debug', 'models', '--bundled'] : ['--help'],
        {
          env: cliEnv(),
          encoding: 'utf8',
          timeout: 6000,
          maxBuffer: 8 * 1024 * 1024,
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      )
      if (agent === 'codex') {
        const bundled = bundledCodexModels(output)
        if (bundled.length) choices = bundled
      } else {
        const options = output.match(/--effort\s+<[^>]+>[^()]*\(([^)]+)\)/)?.[1]
        if (options || !output.includes('--effort')) {
          const supported = options?.split(',').map((s) => s.trim()) ?? []
          choices = choices.map((m) => ({ ...m, efforts: m.efforts.filter((e) => supported.includes(e)) }))
        }
      }
    } catch {
      /* Older CLIs can still accept an explicit model ID. */
    }
    catalog[agent] = choices
  }
  return catalog
}
function git(cwd: string, ...args: string[]) {
  try {
    return execFileSync('git', ['--literal-pathspecs', ...args], {
      cwd,
      env: cliEnv(),
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return ''
  }
}
export function branch(cwd: string) {
  return git(cwd, 'branch', '--show-current').trim() || '—'
}
export function changes(cwd: string): Change[] {
  const list: Change[] = []
  const tracked = git(
    cwd,
    'diff',
    '--no-ext-diff',
    '--no-renames',
    '--numstat',
    '-z',
    'HEAD',
    '--',
    '.',
  ).split('\0')
  const files = git(cwd, 'ls-files', '--others', '--exclude-standard', '-z', '--', '.').split('\0')
  function safe(path: string) {
    return path && !/(^|\/)\.env|\.pem$|\.key$|credentials|id_rsa/i.test(path)
  }
  for (const row of tracked) {
    const [, a, b, path] = row.match(/^(\d+)\t(\d+)\t(.*)$/s) ?? []
    if (!safe(path) || list.length >= 24) continue
    const patch = git(cwd, 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', 'HEAD', '--', path)
    list.push({ path, added: +a, removed: +b, patch: patch.slice(0, 12000) })
  }
  for (const path of files) {
    if (!safe(path) || list.length >= 24) continue
    try {
      const file = join(cwd, path)
      const stat = lstatSync(file)
      if (!stat.isFile() || stat.size > 48000) continue
      const body = readFileSync(file, 'utf8')
      if (body.includes('\0')) continue
      list.push({
        path,
        added: body.split('\n').length - Number(body.endsWith('\n')),
        removed: 0,
        patch: createPatch(path, '', body).slice(0, 12000),
      })
    } catch {
      /* file was moved while sampling */
    }
  }
  return list
}
// Discovery uses the same settings sources and tool isolation as the assistant.
export function assistantOptions(personal: boolean, reads = false) {
  return [
    ...(!reads ? ['--disable-slash-commands'] : []),
    '--setting-sources',
    personal && !reads ? 'user' : '',
    '--settings',
    JSON.stringify({
      disableAllHooks: true,
      autoMemoryEnabled: false,
      ...(reads
        ? {
            permissions: { ask: ['Skill'], deny: ['Bash', 'Write', 'Edit', 'NotebookEdit'] },
          }
        : {}),
    }),
    '--strict-mcp-config',
    '--mcp-config',
    '{"mcpServers":{}}',
  ]
}
type AssistantMode = boolean | 'personal' | 'group'
type Reads = ReturnType<typeof assistantReads>
export function command(job: Job, bot: AssistantMode, sessionId?: string, access?: Reads | GroupAccess) {
  if (bot) {
    if (
      job.agent !== 'claude' ||
      job.project ||
      job.resume ||
      job.settings ||
      (job.botModel && !validBotModel(job.botModel))
    )
      throw new Error('无效的咨询任务')
    const directory =
      access &&
      ('kind' in access
        ? bot === 'group'
          ? access.directory
          : undefined
        : bot === 'personal'
          ? access.skills.directory
          : undefined)
    const reads = !!directory
    return [
      'claude',
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--no-session-persistence',
      ...(job.images?.length || reads ? ['--input-format', 'stream-json'] : []),
      // User plugins can inject long instructions even with tools and slash commands disabled.
      ...(reads
        ? ['--plugin-dir', directory]
        : bot === 'group' || bot === 'personal'
          ? ['--safe-mode']
          : []),
      ...(bot === 'personal' && sessionId ? ['--session-id', sessionId] : []),
      ...(reads ? ['--permission-mode', 'default', '--permission-prompt-tool', 'stdio'] : []),
      '--tools',
      reads ? 'Skill' : '',
      ...assistantOptions(bot === 'personal' || bot === 'group', !!reads),
      ...(job.botModel ? ['--model', job.botModel] : []),
      '--system-prompt',
      job.system || '回答用户提出的问题。',
    ]
  }
  const { model, effort, mode } = job.settings ?? defaults
  if (
    (model && !modelPattern.test(model)) ||
    !Object.hasOwn(effortNames, effort) ||
    !['edit', 'review'].includes(mode)
  )
    throw new Error('无效的会话设置')
  const modelArgs = model ? ['--model', model] : []
  if (job.agent === 'codex')
    return [
      'codex',
      'exec',
      ...(job.delegated
        ? [
            '-c',
            'mcp_servers={}',
            '-c',
            'features.plugins=false',
            '-c',
            'features.skill_mcp_dependency_install=false',
          ]
        : []),
      '--sandbox',
      mode === 'review' ? 'read-only' : 'workspace-write',
      '--json',
      '--skip-git-repo-check',
      ...(job.resume ? ['resume'] : []),
      ...modelArgs,
      ...(effort === 'default' ? [] : ['-c', 'model_reasoning_effort=' + JSON.stringify(effort)]),
      ...(job.resume ? [job.resume] : []),
      '-',
    ]
  return [
    'claude',
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    ...(job.delegated
      ? [
          '--safe-mode',
          ...assistantOptions(true),
          ...(mode === 'review' ? ['--tools', 'Read,Glob,Grep'] : []),
        ]
      : []),
    '--permission-mode',
    mode === 'review' ? 'plan' : 'acceptEdits',
    ...modelArgs,
    ...(effort === 'default' ? [] : ['--effort', effort]),
    ...(job.resume ? ['--resume', job.resume] : []),
  ]
}
export async function execute(
  job: Job,
  bot: AssistantMode,
  cwd: string,
  signal: AbortSignal,
  progress: (step: string) => void,
  sessionId?: string,
  schedule?: ScheduleTool,
  onProgress?: () => void,
  access?: Reads | GroupAccess,
  onText?: (delta: string) => void,
): Promise<Result> {
  const [bin, ...args] = command(job, bot, sessionId, access)
  const reads = bot === 'personal' && access && !('kind' in access) ? access : undefined
  const group = bot === 'group' && access && 'kind' in access ? access : undefined
  const dispatch = reads?.tools.find((tool) => tool.schema.name === 'egri_dispatch' && tool.selected)
  const meter = dispatch && new ClaudeMeter()
  let dispatchEnded: 'selected' | 'invalid' | undefined
  let usageFinal = false
  let flushTimer: NodeJS.Timeout | undefined
  if (onProgress || onText || meter) args.push('--include-partial-messages')
  const actions = reads ? await installActions(reads, schedule) : undefined
  if (reads) reads.check()
  if (group && !group.turn.valid()) throw Error('群技能授权已变化')
  const env = group
    ? groupEnv(group, cliEnv(), cwd)
    : reads
      ? assistantEnv(reads.skills.env, cliEnv())
      : cliEnv()
  const child = spawn(bin, args, { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
  const result: Result = {}
  let retries = 0
  let connectionRetries = 0
  let connectionFailed = false
  const consulting = bot === 'personal' || bot === 'group'
  let limited = false
  let killTimer: NodeJS.Timeout | undefined
  const close = new Promise<number | null>((resolve) => {
    child.once('error', () => resolve(null))
    child.once('close', (code) => resolve(code))
  })
  const stop = () => {
    if (child.pid && !killTimer) {
      try {
        process.kill(-child.pid, 'SIGTERM')
      } catch {}
      killTimer = setTimeout(() => {
        try {
          process.kill(-child.pid!, 'SIGKILL')
        } catch {}
      }, 2000).unref()
    }
  }
  signal.addEventListener('abort', stop, { once: true })
  if (signal.aborted) stop()
  child.stderr.resume()
  child.stdin.on('error', () => {})
  const instructions = !bot && job.settings?.instructions
  const input = instructions ? '会话指令\n' + instructions + '\n\n本次请求\n' + job.prompt : job.prompt
  const write = (frame: object) => {
    if (child.stdin.writable) child.stdin.write(JSON.stringify(frame) + '\n')
  }
  if (reads || group) {
    write({ type: 'control_request', request_id: 'egri-init', request: { subtype: 'initialize' } })
    write({
      type: 'user',
      parent_tool_use_id: null,
      message: { role: 'user', content: claudeContent(input, job.images) },
    })
  } else
    child.stdin.end(
      bot && job.images?.length
        ? JSON.stringify({
            type: 'user',
            parent_tool_use_id: null,
            message: { role: 'user', content: claudeContent(input, job.images) },
          }) + '\n'
        : input,
    )
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  for await (const line of lines) {
    try {
      const event = JSON.parse(line)
      if (meter && event.type === 'stream_event' && !event.parent_tool_use_id) {
        const part = event.event
        if (!dispatchEnded && part?.type === 'message_start') {
          usageFinal = false
          meter.start(part.message?.usage ?? {})
        }
        if (part?.type === 'message_delta') result.usage = meter.delta(part.usage ?? {})
        if (part?.type === 'message_stop' || part?.type === 'message_delta') {
          usageFinal = true
          if (dispatchEnded) stop()
        }
      }
      if (dispatchEnded) continue
      if (
        onText &&
        event.type === 'stream_event' &&
        !event.parent_tool_use_id &&
        !event.parent_agent_id &&
        !event.isSidechain &&
        !event.isMeta &&
        event.event?.type === 'content_block_delta' &&
        event.event.delta?.type === 'text_delta' &&
        typeof event.event.delta.text === 'string'
      )
        onText(event.event.delta.text)
      // Renew only on work, never on retries, usage reports or transport heartbeats.
      if (onProgress && event.type === 'stream_event' && event.event?.type === 'content_block_delta') {
        const delta = event.event.delta
        const value =
          delta?.type === 'text_delta'
            ? delta.text
            : delta?.type === 'thinking_delta'
              ? delta.thinking
              : delta?.type === 'input_json_delta'
                ? delta.partial_json
                : undefined
        if (typeof value === 'string' && value.trim()) onProgress()
      }
      if (
        onProgress &&
        !event.error &&
        (event.type === 'assistant' || event.type === 'user') &&
        Array.isArray(event.message?.content) &&
        event.message.content.some((block: { type: string; text?: string; thinking?: string }) =>
          event.type === 'user'
            ? block.type === 'tool_result'
            : block.type === 'tool_use' ||
              (block.type === 'text' && block.text?.trim()) ||
              (block.type === 'thinking' && block.thinking?.trim()),
        )
      )
        onProgress()
      if ((group || (reads && actions)) && event.type === 'control_request') {
        const reply = group
          ? groupSkillPermission(group.turn, event.request)
          : await skillPermission(reads!, actions!, event.request)
        // The validated selection is terminal. The hub issues the card and
        // receipt; returning a Skill result would start another model round.
        // A rejected MR-only choice is terminal too. Returning the denial
        // to the CLI would spend another model request to reconsider it.
        const selected = reply.behavior === 'allow' && dispatch?.selected?.()
        if (selected || (dispatch && reads?.dispatchOnly && event.request?.subtype === 'can_use_tool')) {
          dispatchEnded = selected ? 'selected' : 'invalid'
          result.usage = meter?.delta({})
          // Some gateways send zero placeholders, then the final counters
          // just after can_use_tool. Drain only usage, never answer the tool.
          if (usageFinal) stop()
          else flushTimer = setTimeout(stop, 500).unref()
          continue
        }
        write({
          type: 'control_response',
          response: { subtype: 'success', request_id: event.request_id, response: reply },
        })
        continue
      }
      if ((reads || group) && event.type === 'result') child.stdin.end()
      // Claude Code backs off for minutes when the local model proxy is down.
      // Keep HTTP retries inside the CLI. Only report explicit protocol signals.
      if (consulting && event.type === 'system' && event.subtype === 'api_retry') {
        retries++
        const wasLimited = limited
        limited = event.error_status === 429 || event.error === 'rate_limit'
        if (limited) {
          connectionRetries = 0
          if (!wasLimited) progress(limitedModel)
        } else if (
          event.error_status === null &&
          ['unknown', 'api_connection_error'].includes(event.error)
        ) {
          connectionRetries++
          if (connectionRetries >= 4) {
            connectionFailed = true
            stop()
          } else progress(retryingModel)
        } else {
          connectionRetries = 0
          if (wasLimited) progress('正在等待模型响应')
        }
      }
      if (consulting && event.type === 'assistant') limited = event.error === 'rate_limit'
      if (consulting && event.type === 'result' && event.api_error_status != null)
        limited = event.api_error_status === 429
      if (event.type === 'thread.started') result.resume = event.thread_id
      if (event.type === 'item.started') {
        const title = (
          {
            command_execution: '正在执行命令',
            file_change: '正在更新文件',
            mcp_tool_call: '正在使用工具',
          } as Record<string, string>
        )[event.item.type]
        if (title) progress(title)
      }
      if (event.type === 'item.completed' && event.item.type === 'agent_message')
        result.answer = event.item.text
      if (event.type === 'assistant') {
        connectionRetries = 0
        for (const block of event.message.content)
          if (block.type === 'tool_use') {
            const skill =
              (reads || group) && block.name === 'Skill' && /^local:[\w-]+$/.test(block.input?.skill)
            if (skill) actions?.find((a) => a.schema.name === block.input.skill.slice(6))?.attempted?.()
            progress('调用 ' + String(skill ? 'Skill · ' + block.input.skill : block.name).slice(0, 100))
          }
      }
      if (event.type === 'result') {
        if (bot && event.usage && typeof event.usage === 'object') {
          result.usage = claudeUsage(event.usage)
          if (retries) result.usage.retries = retries
          if (typeof event.total_cost_usd === 'number' && event.total_cost_usd > 0)
            result.usage.usd = event.total_cost_usd
        }
        if (!event.is_error) {
          result.answer = event.result
          result.resume = event.session_id
        }
      }
    } catch {
      /* non-protocol output */
    }
  }
  const code = await close
  clearTimeout(flushTimer)
  clearTimeout(killTimer)
  signal.removeEventListener('abort', stop)
  if (dispatchEnded && !result.usage?.input && !result.usage?.output) delete result.usage
  if (retries && !result.usage) result.usage = { retries }
  const partial = result.usage ? { usage: result.usage } : {}
  if (dispatchEnded && !signal.aborted)
    return dispatchEnded === 'selected'
      ? { ...partial, answer: '已选择编程任务，等待审批。' }
      : { ...partial, error: '未收到有效的评审分工，未启动任务或重试。' }
  if (limited && (signal.aborted || code !== 0 || !result.answer))
    return { ...partial, failure: 'limited', error: '模型服务限流，本轮未完成，请稍后重试。' }
  if (signal.aborted) return { ...partial, error: '任务已取消或超时' }
  if (connectionFailed)
    return {
      ...partial,
      failure: 'connection',
      error: 'Claude Code 多次无法连接模型服务，请检查本机代理、模型地址和网络后重试。',
    }
  if (!bot) {
    result.branch = branch(cwd)
    result.changes = changes(cwd)
  }
  if (code !== 0 || !result.answer)
    result.error = bin + ' 执行失败，请检查模型授权、思考强度、登录状态、项目权限和 CLI 版本。'
  return bot ? failedToolReply(result) : result
}
