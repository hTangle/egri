import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { obj } from './protocol.ts'
import type { NativeLimits } from '../../timeouts.ts'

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
        'CLAUDE_STREAM_IDLE_TIMEOUT_MS',
        'CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT',
        'MCP_TOOL_TIMEOUT',
      ])
        add('claude', key, vars[key])
    }),
    read('codex', join(env.CODEX_HOME || join(home, '.codex'), 'config.toml'), (raw) => {
      let section = ''
      for (const line of raw.split(/\r?\n/)) {
        if (/^\s*\[/.test(line)) section = line.match(/^\s*\[(mcp_servers|model_providers)\./)?.[1] || ''
        const match = line.match(
          /^\s*(stream_idle_timeout_ms|tool_timeout_sec)\s*=\s*(\d[\d_]*)\s*(?:#.*)?$/,
        )
        if (
          match &&
          section === (match[1] === 'stream_idle_timeout_ms' ? 'model_providers' : 'mcp_servers')
        )
          add('codex', match[1], match[2].replaceAll('_', ''), section === 'mcp_servers' ? 1000 : 1)
      }
    }),
    read(
      'opencode',
      env.OPENCODE_CONFIG ||
        join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode', 'opencode.json'),
      (raw) => {
        const root = obj(JSON.parse(raw))
        for (const provider of Object.values(obj(root.provider))) {
          const p = obj(provider)
          for (const settings of [obj(p.settings), obj(p.options)])
            for (const key of ['headerTimeout', 'chunkTimeout', 'timeout'])
              add('opencode', key, settings[key])
        }
        for (const mcp of Object.values(obj(root.mcp))) add('opencode', 'mcp.timeout', obj(mcp).timeout)
      },
    ),
  ])
  return result
}
