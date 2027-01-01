import { test } from 'node:test'
import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { setImmediate as tick } from 'node:timers/promises'
import { appFor } from '../server/app.ts'
import { Hub } from '../server/hub.ts'
import { Store, secret } from '../server/store.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { putMessage } from '../transcript.ts'
import { Turn } from '../server/runtime/turn.ts'
import { agentEnv } from '../server/runtime/execute.ts'
import type { Execute } from '../server/runtime/execute.ts'
import type { RemoteDetail, RemoteMessage, MessagePage } from '../shared.ts'

const directory = realpathSync(tmpdir())
const options = { roots: [directory], files: { claude: 'test' } }
const launch = { op: 'spawn', id: 'local', agent: 'claude', directory }
function local(run: Execute) {
  const store = new Store(':memory:', secret())
  const runtime = new Runtime(store, { ...options, run })
  const create = () => (runtime.request(launch) as { id: string }).id
  const detail = (id: string) => runtime.request({ op: 'detail', id }) as RemoteDetail
  return { runtime, store, create, detail }
}

test('任务清单实时通知并保留到本轮结束，不进入索引，不串会话或接受迟到更新', async () => {
  let output!: Parameters<Execute>[2]
  let release!: () => void
  const { runtime, store, create, detail } = local(async (_, prompt, out) => {
    out.native('tasks')
    output = out
    if (prompt.text === '开始')
      await new Promise<void>((r) => {
        release = r
      })
    out.finish('result', 'OK')
  })
  const id = create()
  const other = create()
  const send = (text: string) => runtime.request({ op: 'send', id, text })
  send('开始')
  await tick()
  let notices = 0
  const unsubscribe = runtime.subscribe(id, () => notices++)
  const first = output
  first.todos?.([{ id: '2', content: '本轮测试', status: 'in_progress' }])
  first.todos?.([{ id: '2', content: '本轮测试', status: 'in_progress' }])
  assert.equal(notices, 1)
  assert.deepEqual(detail(id).todos, [{ content: '本轮测试', status: 'in_progress' }])
  assert.deepEqual(detail(other).todos, [])
  assert.doesNotMatch(JSON.stringify(runtime.index()), /本轮测试/)
  first.todos?.({ id: '2', status: 'completed' })
  unsubscribe()
  release()
  await tick()
  assert.deepEqual(detail(id).todos, [{ content: '本轮测试', status: 'completed' }])
  send('另一个问题')
  await tick()
  first.todos?.([{ content: '迟到', status: 'pending' }])
  assert.deepEqual(detail(id).todos, [])
  assert.doesNotMatch(JSON.stringify(runtime.index()), /本轮测试/)
  assert.doesNotMatch(JSON.stringify(detail(id).session), /本轮测试/)
  await runtime.shutdown()
  store.db.close()
})

test('Claude can resume a native task by ID after unrelated turns, but not after an explicit clear', async () => {
  const { runtime, store, create, detail } = local(async (_, prompt, out) => {
    out.native('checklist')
    if (prompt.text === 'create') out.todos?.({ id: '7', content: 'check', status: 'pending' })
    if (prompt.text === 'clear') out.todos?.([])
    if (prompt.text === 'done') out.todos?.({ id: '7', status: 'completed' })
    out.finish('result', 'OK')
  })
  const id = create()
  const send = async (text: string) => {
    await runtime.request({ op: 'send', id, text })
    await tick()
    return detail(id).todos
  }
  assert.deepEqual(await send('create'), [{ content: 'check', status: 'pending' }])
  assert.deepEqual(await send('question'), [])
  assert.deepEqual(await send('question'), [])
  assert.deepEqual(await send('done'), [{ content: 'check', status: 'completed' }])
  assert.deepEqual(await send('clear'), [])
  assert.deepEqual(await send('done'), [])
  await runtime.shutdown()
  store.db.close()
})

test('Full Access 仅显式 /plan 单轮进入计划，运行中权限不改变后续设置和发送授权', async () => {
  const modes: string[] = []
  let release!: () => void
  const { runtime, store, detail } = local(async (_, prompt, out) => {
    modes.push(prompt.permission!)
    out.native('plan-once')
    out.steering?.(() => {})
    if (prompt.permission === 'plan') {
      assert.match(prompt.text, /请在计划模式下处理以下任务。\n检查方案/)
      out.permissionMode?.('default')
      await new Promise<void>((r) => {
        release = r
      })
    }
    out.finish('result', 'OK')
    return undefined
  })
  const { id } = runtime.request({ ...launch, permission: 'full-access', confirmFullAccess: true }) as {
    id: string
  }
  const send = (text: string) => runtime.request({ op: 'send', id, text, fullAccess: true })
  send('/plan 检查方案')
  await tick()
  const { session, messages } = detail(id)
  assert.equal(session.permission, 'full-access')
  assert.equal(session.runningPermission, 'default')
  assert.equal(session.steering, undefined)
  assert.equal(messages[0].text, '/plan 检查方案')
  release()
  await tick()
  assert.equal(detail(id).session.runningPermission, undefined)
  assert.throws(() => runtime.request({ op: 'send', id, text: '检查' }), /权限已变化/)
  for (const text of ['继续', '内容含 /plan 指令', '/planner']) {
    send(text)
    await tick()
  }
  assert.deepEqual(modes, ['plan', 'full-access', 'full-access', 'full-access'])
  await runtime.shutdown()
  store.db.close()
})

test('本机直连限制项目与操作，拒绝外部指定原生 ID 和未支持的执行参数', () => {
  const { runtime, store } = local(async () => undefined)
  for (const params of [
    { directory: '/' },
    { nativeId: 'external' },
    { agent: 'codex' },
    { worktree: true },
    { permission: 'auto' },
  ])
    assert.throws(() => runtime.request({ ...launch, ...params }))
  assert.deepEqual(runtime.request({ op: 'agents', id: 'local' }), { agents: ['claude'] })
  const id = (runtime.request(launch) as { id: string }).id
  assert.throws(() => runtime.request({ op: 'send', id, text: 'hi', delivery: 'steer' }))
  assert.throws(() => runtime.request({ op: 'files', id }))
  assert.throws(() => new Runtime(store, { ...options, roots: [] }).request({ op: 'detail', id }))
  assert.deepEqual(
    agentEnv({
      HOME: '/home',
      ADMIN_KEY: 'x',
      EGRI_BRIDGE_TOKEN: 'x',
      DEV_WORKER_KEY: 'x',
      EGRI_NATIVE_HOME: '/state',
      PATH: '/bin',
    }),
    { HOME: '/home', PATH: '/bin' },
  )
  store.db.close()
})

test('隔离并发、会话级单次审批、中断、归档与重启续接', async () => {
  const prompts: (string | undefined)[] = []
  const decisions: boolean[] = []
  const run: Execute = async (_, prompt, out, signal) => {
    prompts.push(prompt.nativeId)
    out.native(prompt.nativeId || 'thread-' + prompt.text)
    out.delta('same-key', '答')
    await new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => resolve(), { once: true })
      out.ask('same-request', 'Bash', { command: 'pwd' }, (allow) => {
        decisions.push(allow)
        out.finish('same-key', '回答')
        resolve()
      })
    })
    return undefined
  }
  const { store, runtime, create, detail } = local(run)
  const a = create(),
    b = create()
  const send = (id: string) => runtime.request({ op: 'send', id, text: id })
  const frames: RemoteMessage[] = []
  const off = runtime.subscribe(a, (m) => {
    if (m) frames.push(m)
  })
  send(a)
  assert.throws(() => send(a))
  assert.throws(() => runtime.request({ op: 'action', id: a, action: 'archive' }))
  send(b)
  const request = detail(a).approvals[0].id
  const decision = { op: 'decide', id: a, request, allow: true }
  assert.throws(() => runtime.request({ ...decision, id: b }))
  assert.equal(detail(a).session.pending, 1)
  const live = detail(a).messages.at(-1)!
  assert.equal(live.live, true)
  runtime.request(decision)
  assert.throws(() => runtime.request(decision))
  const stale = detail(b).approvals[0].id
  runtime.request({ op: 'action', id: b, action: 'abort' })
  assert.throws(() => runtime.request({ ...decision, id: b, request: stale }))
  await tick()
  off()
  assert.deepEqual(decisions, [true])
  assert.deepEqual(
    frames.map((m) => m.text),
    [a, '答', 'Bash · 已允许一次', '回答'],
  )
  assert.equal(detail(a).messages.at(-1)?.id, live.id)
  assert.equal(detail(b).messages.at(-1)?.role, 'error')
  assert.equal(
    detail(b).messages.some((m) => m.live),
    false,
  )
  assert.equal(detail(b).session.pending, 0)
  runtime.request({ op: 'action', id: a, action: 'archive' })
  assert.throws(() => send(a))
  await runtime.shutdown()
  assert.throws(() => send(b))
  const next = new Runtime(store, { ...options, run })
  next.request({ op: 'action', id: a, action: 'resume' })
  next.request({ op: 'send', id: a, text: 'again' })
  assert.deepEqual(prompts, [undefined, undefined, 'thread-' + a])
  assert.throws(() => next.request(decision))
  await next.shutdown()
  const data = JSON.stringify(nextPage(store, a))
  assert.equal(nextPage(store, a).messages.find((m) => m.step)?.step?.command, 'pwd')
  assert.doesNotMatch(data, /same-request/)
  store.db.close()
})

function nextPage(store: Store, id: string) {
  return new Runtime(store, options).request({ op: 'detail', id }) as RemoteDetail
}

test('服务重启清理未完成轮次，翻页不跨会话或丢失边界', async () => {
  const { runtime, store, create, detail } = local(async (_, __, out) => {
    for (let i = 0; i < 202; i++) out.tool('tool-' + i)
    return undefined
  })
  const id = create()
  runtime.request({ op: 'send', id, text: 'first' })
  await tick()
  const { messages, before } = detail(id)
  assert.equal(messages.length, 200)
  const older = runtime.request({ op: 'older', id, before }) as MessagePage
  assert.deepEqual(
    older.messages.map((m) => m.text),
    ['first', 'tool-0', 'tool-1'],
  )
  assert.equal(messages[0].text, 'tool-2')
  store.db
    .prepare("UPDATE runtime_sessions SET json=json_set(json,'$.thinking',1,'$.pending',1) WHERE id=?")
    .run(id)
  store.db.prepare("UPDATE runtime_sessions SET json=json_set(json,'$.checkpoint',json(?)) WHERE id=?").run(
    JSON.stringify({
      turn: older.messages[0].id,
      approvals: 1,
      questions: 0,
      background: 2,
      snapshot: false,
    }),
    id,
  )
  const recovered = nextPage(store, id)
  assert.equal(recovered.outcome?.background, 2)
  assert.equal(recovered.interrupted, true)
  assert.equal(recovered.session.thinking, false)
  assert.equal(recovered.session.pending, 0)
  assert.match(recovered.messages.at(-1)!.text, /重启/)
  store.db.close()
})

test('实时草稿合并，超时或含凭据的审批拒绝，已关闭的轮次不会收到迟到内容', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const saved: RemoteMessage[] = [],
    frames: string[] = [],
    decisions: boolean[] = []
  const turn = new Turn(
    {
      native: () => {},
      save: (m) => saved.push(m),
      event: (m) => {
        if (m) frames.push(m.text)
      },
    },
    100,
  )
  const out = turn.output
  for (const s of ['甲', '乙', '丙']) out.delta('1', s)
  assert.deepEqual(frames, ['甲'])
  t.mock.timers.tick(65)
  assert.deepEqual(frames, ['甲', '甲乙丙'])
  out.finish('1')
  out.ask('1', 'Bash', { command: 'pwd' }, (allow) => decisions.push(allow))
  const stale = turn.approvals[0].id
  t.mock.timers.tick(100)
  assert.throws(() => turn.decide(stale, true))
  out.ask('2', 'tool', { apiKey: 'fixture' }, (allow) => decisions.push(allow))
  out.ask('3', 'tool', { body: 'x'.repeat(32001) }, (allow) => decisions.push(allow))
  assert.equal(turn.approvals.length, 0)
  assert.deepEqual(decisions, [false, false, false])
  assert.match(saved[1].text, /超时/)
  assert.doesNotMatch(JSON.stringify(saved), /fixture|pwd/)
  out.ask('4', 'Bash', { command: 'pwd' }, (allow) => decisions.push(allow))
  out.close()
  out.delta('1', 'late')
  t.mock.timers.tick(300)
  assert.equal(turn.live.length, 0)
  assert.equal(turn.approvals.length, 0)
  assert.equal(decisions.length, 3)
})

test('原生接口仅限本机所有者，退出后已有 SSE 不再传递正文', async (t) => {
  const { store, runtime, create } = local(async (_, __, out) => {
    out.delta('message', 'private-body')
    out.finish('message')
    return undefined
  })
  const app = appFor(new Hub(store), { runtime })
  const id = create()
  const base = await app.listen({ port: 0, host: '127.0.0.1' })
  const signal = AbortSignal.timeout(4000)
  t.after(async () => {
    app.server.closeAllConnections()
    await app.close()
    store.db.close()
  })
  const path = '/api/runtime/events?id=' + id
  const ticket = store.ticket('admin')
  const owner = { egri_native: ticket }
  const guest = await app.inject('/api/state')
  assert.equal(guest.statusCode, 401)
  assert.deepEqual(guest.json(), { error: '请登录', runtime: true })
  for (const url of ['/api/bridge', '/worker/claim'])
    assert.equal((await app.inject({ method: 'POST', url, payload: {}, cookies: owner })).statusCode, 404)
  assert.equal((await app.inject({ url: path, cookies: { egri: ticket } })).statusCode, 401)
  for (const role of ['member', 'dev', 'admin'] as const) {
    const user = store.accounts.put({ ...store.accounts.get('admin')!, role, id: 'other-' + role })
    const cookies = { egri_native: store.ticket(user.id) }
    assert.equal((await app.inject({ url: path, cookies })).statusCode, 403)
    assert.equal(
      (await app.inject({ method: 'POST', url: '/api/runtime', cookies, payload: { op: 'detail', id } }))
        .statusCode,
      403,
    )
  }
  const state = (await app.inject({ url: '/api/state', cookies: owner })).json()
  assert.ok(state.runtime && !state.bridge)
  const res = await fetch(base + path, { headers: { cookie: 'egri_native=' + ticket }, signal })
  assert.equal(res.status, 200)
  const reader = res.body!.getReader()
  assert.match(new TextDecoder().decode((await reader.read()).value), /connected/)
  store.logout(ticket)
  runtime.request({ op: 'send', id, text: 'new' })
  await reader.read().then(
    ({ done }) => assert.ok(done),
    () => assert.ok(!signal.aborted),
  )
  assert.equal((await app.inject({ url: path, cookies: owner })).statusCode, 401)
})

test('自定义会话名经过首次提问、归档和重启后保持，原生线程不变', async () => {
  const { runtime, store, create, detail } = local(async (_, prompt, out) => {
    out.native('thread-1')
    out.finish('message', prompt.text)
    return undefined
  })
  const id = create()
  const rename = { op: 'rename', id, title: '  排查索引问题  ' }
  assert.throws(() => runtime.request({ ...rename, title: '   ' }))
  assert.throws(() => runtime.request({ ...rename, title: 'a'.repeat(81) }))
  assert.throws(() => runtime.request(rename, () => {}, 'feishu'), /工作台/)
  runtime.request(rename)
  runtime.request({ op: 'send', id, text: '第一条消息' })
  assert.throws(() => runtime.request(rename), /任务结束/)
  await tick()
  assert.equal(detail(id).session.title, '排查索引问题')
  runtime.request({ op: 'action', id, action: 'archive' })
  const saved = new Runtime(store, options).detail(id)
  assert.equal(saved.session.nativeId, 'thread-1')
  assert.equal(saved.session.title, '排查索引问题')
  assert.equal(saved.session.archived, true)
  store.db.close()
})

test('会话配置按 ID 持久化，校验能力、运行状态及 Full Access 二次确认', async () => {
  const calls: Array<{ permission?: string; model?: string; effort?: string; nativeId?: string }> = []
  const { runtime, store, detail, create } = local(async (_, prompt, out) => {
    calls.push(prompt)
    out.native(prompt.nativeId || 'thread')
    return undefined
  })
  for (const invalid of [
    { permission: 'full-access' },
    { model: '--help' },
    { model: 'sk-abcdefghijklmnop' },
    { effort: 'unsupported' },
    { permission: '__proto__' },
    { permission: 'read-only' },
  ])
    assert.throws(() => runtime.request({ ...launch, ...invalid }))
  const other = create()
  const { id } = runtime.request({ ...launch, permission: 'plan', model: 'sonnet', effort: 'low' }) as {
    id: string
  }
  assert.equal(detail(id).session.permission, 'plan')
  assert.equal(detail(id).session.model, 'sonnet')
  assert.equal(detail(id).session.effort, 'low')
  const change = { op: 'change', id, field: 'permission', value: 'full-access' }
  assert.throws(() => runtime.request(change), /确认/)
  assert.throws(() => runtime.request({ ...change, confirmFullAccess: true }, () => {}, 'feishu'), /工作台/)
  assert.throws(() => runtime.request({ op: 'models', id }, () => {}, 'feishu'), /工作台/)
  assert.throws(() => runtime.request({ ...change, field: 'model', value: '--bad' }))
  runtime.request({ ...change, confirmFullAccess: true })
  assert.throws(() => runtime.request({ ...change, field: 'effort', value: 'none' }), /强度/)
  runtime.request({ ...change, field: 'effort', value: 'high' })
  const send = { op: 'send', id, text: 'hi' }
  assert.throws(() => runtime.request(send), /权限已变化/)
  runtime.request({ ...send, fullAccess: true })
  assert.throws(() => runtime.request({ ...change, value: 'default' }), /任务结束/)
  await tick()
  assert.equal(calls[0].permission, 'full-access')
  assert.equal(calls[0].model, 'sonnet')
  assert.equal(calls[0].effort, 'high')
  runtime.request(send, () => {}, 'feishu')
  await tick()
  assert.equal(calls[1].permission, 'default')
  assert.equal(calls[1].nativeId, 'thread')
  assert.equal(detail(id).session.permission, 'full-access')
  runtime.request({ ...change, field: 'model', value: 'opus' })
  assert.equal(detail(id).session.effort, '')
  assert.equal(detail(other).session.permission, 'default')
  assert.equal(detail(other).session.model, '')
  const persisted = new Runtime(store, options).detail(id).session
  assert.equal(persisted.permission, 'full-access')
  assert.equal(persisted.model, 'opus')
  assert.equal(persisted.nativeId, 'thread')
  runtime.request({ ...change, value: 'default' })
  assert.throws(() => runtime.request({ ...send, fullAccess: true }), /权限已变化/)
  store.db.close()
})

test('同一工具原位更新，跨轮次统计不重复，执行细节不会进入会话索引', async () => {
  const { runtime, store, create, detail } = local(async (_, prompt, out) => {
    out.native(prompt.nativeId || 'thread')
    out.step('one', { name: 'Bash', input: { command: 'pwd' } })
    out.step('two', { name: 'Read', input: { file_path: './test' } })
    out.step('two', { status: 'completed', output: '正文' })
    out.step('one', { status: 'completed', output: 'project' })
    out.usage({ input: 50, output: 2, cacheRead: 20, context: 52, limit: 1000 })
    return undefined
  })
  const id = create()
  const send = () => runtime.request({ op: 'send', id, text: '查看' })
  const events: RemoteMessage[] = []
  const off = runtime.subscribe(id, (m) => {
    if (m?.step) events.push(m)
  })
  send()
  await tick()
  off()
  assert.equal(events[0].id, events[3].id)
  assert.equal(events[0].seq, events[3].seq)
  assert.equal(events[3].step?.status, 'completed')
  const map = new Map<string, RemoteMessage>()
  putMessage(map, events[3])
  putMessage(map, events[0])
  assert.equal(map.get(events[0].id)?.step?.status, 'completed')
  assert.deepEqual(
    detail(id)
      .messages.filter((m) => m.step)
      .map((m) => m.step?.output),
    ['project', '正文'],
  )
  assert.doesNotMatch(JSON.stringify(runtime.index()), /cacheRead|正文|pwd/)
  assert.throws(
    () => runtime.request({ op: 'legacyTrace', id, seq: events[0].seq }, () => {}, 'feishu'),
    /工作台/,
  )
  send()
  await tick()
  const recovered = nextPage(store, id)
  assert.deepEqual(recovered.usage?.cumulative, { turns: 2, input: 100, output: 4 })
  assert.equal(recovered.usage?.context, 52)
  assert.equal(recovered.messages.filter((m) => m.step).length, 4)
  store.db.close()
})

test('高风险参数与输出在 SSE 和持久化前隐藏，拒绝和中断状态保留', () => {
  const saved: RemoteMessage[] = []
  const t = new Turn({ native() {}, event() {}, save: (m) => saved.push(m) })
  const out = t.output
  out.step('s', { name: 'Bash', input: { command: 'cat .env' } })
  out.step('s', { output: 'fake-private', status: 'completed' })
  out.step('env', { name: 'Bash', input: { command: 'echo $SERVICE_TOKEN' } })
  out.step('env', { output: 'raw-private', status: 'completed' })
  out.step('x', { name: 'Read', input: { path: 'config' } })
  out.step('x', { output: 'authorization: Bearer fixture-private', status: 'completed' })
  out.step('m', { name: 'MCP', input: { apiKey: 'test-private' } })
  out.step('n', { name: 'Read', output: 'a'.repeat(20000) })
  assert.match(saved.at(-1)!.step!.output!, /已截断/)
  out.step('d', { name: 'Bash', input: { command: 'pwd' } })
  out.ask('ask', 'Bash', { command: 'pwd' }, () => {}, 'd')
  t.decide(t.approvals[0].id, false)
  out.step('d', { status: 'completed' })
  assert.equal(saved.at(-1)!.step?.status, 'denied')
  t.abort()
  assert.equal(saved.at(-1)!.step?.status, 'interrupted')
  assert.doesNotMatch(JSON.stringify(saved), /private|cat .env|Bearer/)
  assert.match(JSON.stringify(saved), /已隐藏/)
})

test('同目录 Claude 会话的选择独立，切换、恢复默认、并行续聊和重启不串模型', async () => {
  const calls: Array<[string, string | undefined, string | undefined]> = []
  const run: Execute = async (_, prompt, out) => {
    calls.push([prompt.text, prompt.model, prompt.nativeId])
    out.native(prompt.nativeId || 'thread-' + prompt.text)
    await tick()
    out.finish('response', 'done')
    return undefined
  }
  const { runtime, store, create } = local(run)
  const a = create(),
    b = create()
  const change = (r: Runtime, id: string, value: string) =>
    r.request({ op: 'change', id, field: 'model', value })
  const send = (r: Runtime, id: string, text: string) => r.request({ op: 'send', id, text })
  change(runtime, b, 'vendor/b')
  send(runtime, b, 'b')
  change(runtime, a, 'vendor/a')
  send(runtime, a, 'a')
  await tick()
  await runtime.shutdown()
  const next = new Runtime(store, { ...options, run })
  assert.equal(next.detail(a).session.model, 'vendor/a')
  assert.equal(next.detail(b).session.model, 'vendor/b')
  change(next, a, '')
  send(next, a, 'a2')
  send(next, b, 'b2')
  await next.shutdown()
  assert.deepEqual(calls, [
    ['b', 'vendor/b', undefined],
    ['a', 'vendor/a', undefined],
    ['a2', undefined, 'thread-a'],
    ['b2', 'vendor/b', 'thread-b'],
  ])
  store.db.close()
})
