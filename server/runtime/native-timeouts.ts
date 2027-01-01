import { constants } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'smol-toml'
import { obj, type Prompt, type RuntimeAgent } from './protocol.ts'
import { nativeDefaults, nativeKeys, type NativeTiming, type NativeLimits } from '../../timeouts.ts'

// No project paths or CLI execution. Show only numeric overrides in recognized
// sections. These are user settings, not a guess at the per-request policy.
async function config(file: string) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > 1024 * 1024) throw Error('invalid settings')
    return await handle.readFile('utf8')
  } finally {
    await handle.close()
  }
}

export async function nativeTimeouts(home = homedir(), env = process.env) {
  const result: NativeLimits = { claude: {}, codex: {}, opencode: {} }
  function add(agent: keyof NativeLimits, key: string, value: unknown, scale = 1) {
    const n =
      value === false
        ? 0
        : (typeof value === 'string' || typeof value === 'number') && /^\d{1,12}$/.test(String(value))
          ? Number(value) * scale
          : NaN
    if (!Number.isSafeInteger(n)) return
    const values = (result[agent][key] ??= [])
    if (!values.includes(n) && values.length < 8) values.push(n)
  }
  async function read(agent: keyof NativeLimits, path: string, apply: (raw: string) => void) {
    try {
      apply(await config(path))
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') result[agent].unreadable = [1]
    }
  }
  await Promise.all([
    read('claude', join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'settings.json'), (raw) => {
      const vars = obj(obj(JSON.parse(raw)).env)
      for (const key of [
        'API_TIMEOUT_MS',
        'BASH_DEFAULT_TIMEOUT_MS',
        'BASH_MAX_TIMEOUT_MS',
        'CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS',
        'CLAUDE_STREAM_IDLE_TIMEOUT_MS',
        'CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT',
        'MCP_TOOL_TIMEOUT',
      ])
        add('claude', key, vars[key])
    }),
    read('codex', join(env.CODEX_HOME || join(home, '.codex'), 'config.toml'), (raw) => {
      const root = parse(raw)
      add('codex', 'background_terminal_max_timeout', root.background_terminal_max_timeout)
      for (const server of Object.values(obj(root.mcp_servers)))
        add('codex', 'tool_timeout_sec', obj(server).tool_timeout_sec, 1000)
      for (const provider of Object.values(obj(root.model_providers)))
        add('codex', 'stream_idle_timeout_ms', obj(provider).stream_idle_timeout_ms)
    }),
    read(
      'opencode',
      env.OPENCODE_CONFIG ||
        join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode', 'opencode.json'),
      (raw) => {
        const root = obj(JSON.parse(raw))
        for (const provider of Object.values({ ...obj(root.provider), ...obj(root.providers) })) {
          const p = obj(provider)
          for (const settings of [obj(p.settings), obj(p.options)])
            for (const key of ['headerTimeout', 'chunkTimeout', 'timeout'])
              add('opencode', key, settings[key])
        }
        const mcp = obj(root.mcp)
        add('opencode', 'mcp.timeout.execution', obj(mcp.timeout).execution)
        for (const server of Object.values(obj(mcp.servers)))
          add('opencode', 'mcp.servers.*.timeout.execution', obj(obj(server).timeout).execution)
        for (const server of Object.values(mcp)) add('opencode', 'mcp.timeout', obj(server).timeout)
      },
    ),
  ])
  return result
}

// The API accepts only numbers. Do not forward arbitrary configuration or
// invalidate unrelated idle processes when another agent's settings change.
export function nativeTiming(agent: RuntimeAgent, settings: NativeTiming) {
  const result = { ...nativeDefaults }
  let custom = false
  for (const key of nativeKeys) {
    const n = settings[key]
    if (key.startsWith(agent) && Number.isInteger(n) && n > 0 && n <= 1440) {
      result[key] = n
      custom = true
    }
  }
  return custom ? result : undefined
}

export function claudeTiming(p: Prompt) {
  const t = p.nativeTiming
  if (!t || p.permission === 'read-only' || p.manualCompact) return
  const env: Record<string, string> = {}
  if (t.claudeBashMinutes) env.BASH_DEFAULT_TIMEOUT_MS = String(t.claudeBashMinutes * 60000)
  if (t.claudeBashMaxMinutes) env.BASH_MAX_TIMEOUT_MS = String(t.claudeBashMaxMinutes * 60000)
  if (t.claudeStallMinutes) env.CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS = String(t.claudeStallMinutes * 60000)
  return Object.keys(env).length ? env : undefined
}

// Only refer to enabled servers with a concrete transport in the local user's
// config. Never add a server, pass its URL or touch the private scheduling bridge.
export async function codexTiming(p: Prompt, env: NodeJS.ProcessEnv) {
  const args: string[] = []
  const t = p.nativeTiming
  if (!t) return args
  if (t.codexPollMinutes) args.push('-c', 'background_terminal_max_timeout=' + t.codexPollMinutes * 60000)
  if (!t.codexMcpMinutes || p.continuation || p.deviceTask || p.permission === 'read-only') return args
  try {
    const file = join(env.CODEX_HOME || join(env.HOME || homedir(), '.codex'), 'config.toml')
    const root = parse(await config(file))
    for (const [name, value] of Object.entries(obj(root.mcp_servers))) {
      const server = obj(value)
      if (
        !/^[A-Za-z0-9_-]{1,128}$/.test(name) ||
        server.enabled === false ||
        (!server.command && !server.url)
      )
        continue
      args.push('-c', 'mcp_servers.' + name + '.tool_timeout_sec=' + t.codexMcpMinutes * 60)
    }
  } catch {
    // Missing or unsupported local files must not prevent non-MCP work.
  }
  return args
}

const inspectVersion = promisify(execFile)
let openCodeVersion: { tag: string; supported: boolean } | undefined

// Older OpenCode builds can interpret mcp.timeout as a server declaration.
// Probe only on opt-in and cache the result until the executable changes.
export async function supportsOpenCodeTiming(file: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  try {
    const info = await stat(file)
    const tag = JSON.stringify([file, info.dev, info.ino, info.size, info.mtimeMs])
    if (openCodeVersion?.tag === tag) return openCodeVersion.supported
    const version = await inspectVersion(file, ['--version'], {
      env,
      signal,
      timeout: 4000,
      maxBuffer: 8192,
    })
    const supported = /^(?:opencode\s+)?v?2\.\d+\.\d+\b/i.test(version.stdout.trim())
    openCodeVersion = { tag, supported }
    return supported
  } catch {
    return false
  }
}

// OpenCode v2 separates tool execution from the transport startup and catalog
// timeouts. Only merge JSON we created ourselves. Preserve user inline config.
export function openCodeTiming(p: Prompt, env: NodeJS.ProcessEnv) {
  const minutes = p.nativeTiming?.opencodeMcpMinutes
  if (!minutes || p.permission === 'read-only' || p.deviceTask) return env
  const inline = env.OPENCODE_CONFIG_CONTENT
  if (inline && !p.privateTask && !p.continuation) return env
  const content = inline ? JSON.parse(inline) : {}
  content.mcp = { ...content.mcp, timeout: { ...content.mcp?.timeout, execution: minutes * 60000 } }
  return { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(content) }
}
