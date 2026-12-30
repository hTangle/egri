import { gatewayArgs } from './codex.ts'
import { spawn } from 'node:child_process'
import { ensure } from '../hub.ts'
import { agentEnv } from './execute.ts'
import { compactCodexImages } from './codex-echo.ts'
import { obj } from './protocol.ts'
import type { Frame } from './protocol.ts'
import type { Target } from './history/types.ts'
import { maxBytes, tooLarge, missing } from './history/types.ts'

type Call = (method: string, params: Frame) => Promise<Frame>

// A one-shot history client. No prompts, terminal commands or tool callbacks.
export function inspectCodex<T>(target: Target, work: (call: Call) => Promise<T>, gateway = false) {
  return historyRpc(target, ['app-server', ...(gateway ? gatewayArgs : [])], async (call) => {
    await call('initialize', {
      clientInfo: { name: 'egri', version: '0.4.0' },
      capabilities: { experimentalApi: false },
    })
    return work(call)
  })
}
export function forkOpenCode(target: Target, sessionId: string, guard: () => void) {
  return historyRpc(target, ['acp'], async (call) => {
    const { agentCapabilities } = await call('initialize', { protocolVersion: 1, clientCapabilities: {} })
    const { fork } = obj(obj(agentCapabilities).sessionCapabilities)
    ensure(fork && typeof fork === 'object', '当前 ACP 未声明支持分叉', 409)
    guard()
    const result = await call('session/fork', { sessionId, cwd: target.directory, mcpServers: [] })
    const id = result.sessionId
    ensure(
      typeof id === 'string' && /^ses_[a-zA-Z0-9_-]{1,140}$/.test(id) && id !== sessionId,
      '未确认 OpenCode 分叉',
      409,
    )
    return id
  })
}
async function historyRpc<T>(
  { file, directory: cwd, agent }: Target,
  args: string[],
  work: (call: Call) => Promise<T>,
) {
  const acp = agent === 'opencode'
  const child = spawn(file, args, {
    cwd,
    env: { ...agentEnv(process.env), PWD: cwd },
    stdio: ['pipe', 'pipe', 'ignore'],
    timeout: 25000,
    killSignal: 'SIGKILL',
  })
  child.on('error', () => child.stdout.destroy())
  child.stdin.on('error', () => child.stdout.destroy())
  const chunks = child.stdout.setEncoding('utf8')[Symbol.asyncIterator]()
  let seq = 0,
    buffer = '',
    size = 0
  const send = (row: Frame) =>
    child.stdin.write(JSON.stringify(acp ? { jsonrpc: '2.0', ...row } : row) + '\n')
  const call: Call = async (method, params) => {
    const id = ++seq
    send({ method, id, params })
    let start = 0
    for (;;) {
      const end = buffer.indexOf('\n', start)
      if (end < 0) {
        const next = await chunks.next()
        ensure(!next.done, 'Codex 查询服务已退出', 502)
        // History imports only text. Discard repeated base64 bytes as they arrive,
        // keeping the original budget for all other JSON, including tool output.
        const part: string = next.value
        const before = buffer.length
        buffer =
          method === 'thread/read' || method === 'thread/turns/list'
            ? compactCodexImages(buffer, part)
            : buffer + part
        const removed = before + part.length - buffer.length
        size += Buffer.byteLength(part) - removed
        ensure(size <= maxBytes, tooLarge, 413)
        start = before
        continue
      }
      start = 0
      const line = buffer.slice(0, end)
      buffer = buffer.slice(end + 1)
      if (!line.trim()) continue
      const row = obj(JSON.parse(line))
      if (row.method && row.id != null) {
        send({ id: row.id, error: { code: -32601, message: 'Read-only client' } })
        continue
      }
      if (row.id !== id) continue
      if (row.error && method === 'thread/turns/list' && obj(row.error).code === -32601)
        return { legacy: true }
      ensure(
        !row.error && row.result,
        method === 'thread/read'
          ? missing
          : acp
            ? 'OpenCode 分叉失败，请核对原生历史'
            : 'Codex 查询失败，请检查版本',
        409,
      )
      if (!acp && method === 'initialize') send({ method: 'initialized', params: {} })
      return obj(row.result)
    }
  }
  try {
    return await work(call)
  } finally {
    child.stdin.end()
    const timer = setTimeout(() => child.kill('SIGKILL'), 900)
    timer.unref()
    child.once('close', () => clearTimeout(timer))
  }
}
