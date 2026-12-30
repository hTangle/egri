// Real CLI baseline, without a session server. Explicit opt-in, no tool approvals,
// transcript dumps, credentials or CLI stderr in the report.
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { runnerCodex } from '../server/local-codex.ts'

const prompt =
  '不要调用工具或读写文件。只输出 16 行中文短句，每行 18 至 25 个字，依次描写从清晨到夜晚的光线变化。第一行以 LIGHT-START 开头，最后一行以 LIGHT-END 结尾。'
const agents = [...new Set(process.argv.slice(2))]
if (!agents.length || agents.some((name) => !['claude', 'codex', 'opencode'].includes(name)))
  throw Error('请明确指定实际调用的 CLI，例如 npm run test:protocol -- claude codex opencode')

async function sample(agent: string, cwd: string, executable: string) {
  const args =
    agent === 'claude'
      ? [
          '-p',
          '--output-format',
          'stream-json',
          '--verbose',
          '--include-partial-messages',
          '--no-session-persistence',
          '--tools',
          '',
        ]
      : agent === 'codex'
        ? ['app-server']
        : ['acp']
  const child = spawn(executable, args, {
    cwd,
    env: { ...process.env, PWD: cwd },
    stdio: ['pipe', 'pipe', 'ignore'],
    timeout: 150000,
  })
  const closed = once(child, 'close').catch(() => undefined)
  child.stdin.on('error', () => child.kill())
  const write = (body: object) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n')
  const send = (method: string, params: object, id?: number) => write({ method, params, id })
  let session = '',
    turn = '',
    text = '',
    final = '',
    complete = false
  const times: number[] = []
  const start = Date.now()
  function append(delta: unknown) {
    if (typeof delta !== 'string' || !delta) return
    times.push(Date.now() - start)
    text += delta
  }
  try {
    if (agent === 'claude') child.stdin.end(prompt)
    if (agent === 'codex')
      send(
        'initialize',
        {
          clientInfo: { name: 'egri_stream_test', version: '0.4.0' },
          capabilities: { experimentalApi: false },
        },
        1,
      )
    if (agent === 'opencode')
      send(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        },
        1,
      )
    for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
      // Protocol only. Never forward the contents of malformed output.
      let e
      try {
        e = JSON.parse(line)
      } catch {
        continue
      }
      if (!e || e.error) break
      const p = e.params,
        method = e.method
      if (method && e.id != null) {
        write({ id: e.id, error: { code: -32601, message: 'Unavailable in protocol test' } })
        continue
      }
      if (agent === 'claude') {
        if (e.type === 'stream_event' && !e.parent_tool_use_id && e.event?.delta?.type === 'text_delta')
          append(e.event.delta.text)
        if (e.type === 'result') {
          complete = e.subtype === 'success'
          final = e.result
          break
        }
      } else if (agent === 'codex') {
        if (e.id === 1) {
          send('initialized', {})
          send('thread/start', { cwd, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never' }, 2)
        }
        if (e.id === 2) {
          session = e.result?.thread?.id
          if (!session) break
          send('turn/start', { threadId: session, input: [{ type: 'text', text: prompt }] }, 3)
        }
        if (e.id === 3) turn = e.result?.turn?.id
        if (!session || !turn || p?.threadId !== session) continue
        if (method === 'turn/completed' && p.turn?.id === turn) {
          complete = p.turn.status === 'completed'
          break
        }
        if (p.turnId !== turn) continue
        if (method === 'item/agentMessage/delta') append(p.delta)
        if (method === 'item/completed' && p.item?.type === 'agentMessage') final += p.item.text
      } else {
        if (e.id === 1) send('session/new', { cwd, mcpServers: [] }, 2)
        if (e.id === 2) {
          session = e.result?.sessionId
          if (!session) break
          send('session/prompt', { sessionId: session, prompt: [{ type: 'text', text: prompt }] }, 3)
        }
        if (e.id === 3) {
          complete = e.result?.stopReason === 'end_turn'
          break
        }
        if (
          session &&
          p?.sessionId === session &&
          method === 'session/update' &&
          p.update?.sessionUpdate === 'agent_message_chunk' &&
          p.update.content?.type === 'text'
        )
          append(p.update.content.text)
      }
    }
    const span = times.at(-1)! - times[0]
    if (
      !complete ||
      times.length < 2 ||
      span < 80 ||
      !text.includes('LIGHT-START') ||
      !text.includes('LIGHT-END') ||
      (agent !== 'opencode' && text !== final)
    )
      throw Error('未得到完整的原生正文增量')
    console.log(
      agent,
      '通过，正文片段',
      times.length,
      '，首段等待',
      times[0],
      'ms，首末片段相隔',
      span,
      'ms',
    )
  } finally {
    child.stdin.end()
    child.kill()
    const timer = setTimeout(() => child.kill('SIGKILL'), 4000)
    await closed
    clearTimeout(timer)
  }
}
for (const agent of agents) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-protocol-')))
  try {
    execFileSync('git', ['init', '-q', dir])
    const codex =
      agent === 'codex' ? runnerCodex(dir, process.env.PATH ?? '', process.env.EGRI_CODEX_BIN) : undefined
    await sample(agent, dir, codex?.file ?? agent)
  } catch {
    console.error(agent, '原生协议检查失败，请检查 CLI 版本、登录状态、连接和输出粒度')
    process.exitCode = 1
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
