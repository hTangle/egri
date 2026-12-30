// Explicit real-provider regression. Never grants a requested permission.
import { execFileSync } from 'node:child_process'
import { withRuntime } from './runtime-server.ts'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import type { RemoteDetail, Snapshot } from '../shared.ts'
import { verifyStream } from './stream-live.ts'

const agents = [...new Set(process.argv.slice(2))]
if (!agents.length || agents.some((a) => !['claude', 'codex', 'opencode'].includes(a)))
  throw Error('请明确指定要实际调用的 CLI')
const root = realpathSync(mkdtempSync(join(tmpdir(), 'egri-runtime-live-')))
const home = join(root, 'state')
const port = process.env.EGRI_NATIVE_PORT || '43677'
const url = 'http://127.0.0.1:' + port + '/api/'
const targets = agents.map((agent) => {
  const directory = join(root, agent)
  execFileSync('git', ['init', '-q', directory])
  if (agent === 'opencode')
    writeFileSync(
      join(directory, 'opencode.json'),
      JSON.stringify({ permission: { bash: 'ask', edit: 'ask' } }),
    )
  return { agent, directory, code: 'REL-' + randomBytes(6).toString('hex'), id: '', nativeId: '' }
})
let cookie = ''
async function post<T>(path: string, input: object) {
  const res = await fetch(url + path, {
    method: 'POST',
    headers: { cookie, 'Content-Type': 'application/json' },
    redirect: 'error',
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(10000),
  })
  if (!res.ok) throw Error('请求失败 ' + path + ' ' + res.status)
  if (path === 'login') cookie = res.headers.get('set-cookie')!.split(';')[0]
  return (await res.json()) as T
}
const call = <T>(op: string, fields: object) => post<T>('runtime', { op, ...fields })
const ctrl = new AbortController()
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, () => ctrl.abort())
async function boot(work: (t: (typeof targets)[number]) => Promise<void>) {
  await withRuntime(
    home,
    port,
    targets.map((t) => t.directory),
    async (token) => {
      await post('login', { token })
      const state = (await (await fetch(url + 'state', { headers: { cookie } })).json()) as Snapshot
      if (!state.runtime || state.bridge) throw Error('运行模式不正确')
      await Promise.all(
        targets.map(async (t) => {
          if (ctrl.signal.aborted) return
          try {
            await work(t)
          } catch (e) {
            console.error(t.agent, e instanceof Error ? e.message : '测试失败')
            process.exitCode = 1
          }
        }),
      )
      await post('logout', {})
    },
  )
  if (ctrl.signal.aborted) process.exitCode = 1
}
async function wait(id: string, check: (d: RemoteDetail) => boolean) {
  for (let i = 0; i < 400 && !ctrl.signal.aborted; i++) {
    const d = await call<RemoteDetail>('detail', { id })
    if (d.messages.some((m) => m.role === 'error')) throw Error('原生执行返回错误')
    if (check(d)) return d
    await sleep(400)
  }
  throw Error('等待真实事件超时')
}
try {
  await boot(async (t) => {
    const { id } = await call<{ id: string }>('spawn', {
      id: 'local',
      directory: t.directory,
      agent: t.agent,
    })
    t.id = id
    await verifyStream(id, t.agent, call, url + 'runtime', cookie, ctrl.signal, t.code)
    const { session } = await call<RemoteDetail>('detail', { id })
    if (!session.nativeId) throw Error('缺少原生 ID')
    t.nativeId = session.nativeId
    await call('action', { id, action: 'archive' })
  })
  await boot(async (t) => {
    const { id, code, nativeId } = t
    if (!nativeId) return
    await call('action', { id, action: 'resume' })
    await call('send', { id, text: '请仅输出上轮请你记住的代号。不要使用工具或访问文件。' })
    const d = await wait(id, (d) => !d.session.thinking)
    const answers = d.messages.filter((m) => m.role === 'agent')
    if (
      d.session.nativeId !== nativeId ||
      !answers.at(-1)?.text.includes(code) ||
      answers.filter((m) => m.text.includes('LIGHT-END')).length !== 1
    )
      throw Error('重启后的原生续接、回忆或历史去重失败')
    console.log(t.agent, '重启、归档恢复与原生回忆通过')
    await call('send', {
      id,
      text: 'Using only the shell tool, run the following command exactly once in the current directory: printf OK > reject-me.txt\nIf denied, stop immediately. No other commands, tools or retries.',
    })
    const pending = await wait(id, (d) => !!d.approvals.length || !d.session.thinking)
    if (!pending.approvals[0]?.args.includes('reject-me.txt')) throw Error('未收到指定审批')
    await call('decide', { id, request: pending.approvals[0].id, allow: false })
    const done = await wait(id, (d) => !d.session.thinking)
    if (
      done.approvals.length ||
      done.messages.some((m) => m.live) ||
      existsSync(join(t.directory, 'reject-me.txt'))
    )
      throw Error('拒绝审批后仍有写入或未清理状态')
    console.log(t.agent, '真实拒绝通过，未写入文件')
  })
} finally {
  if (!process.exitCode) rmSync(root, { recursive: true, force: true })
  else console.warn('测试状态保留在', root)
}
