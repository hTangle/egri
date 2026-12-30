import { test } from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { realpathSync } from 'node:fs'
import { Store, key, profile, secret } from '../server/store.ts'
import { addWork, routeKey, workAnswer } from '../server/work.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { appFor } from '../server/app.ts'
import { Hub } from '../server/hub.ts'
import { queueLimit } from '../shared.ts'
import type { Source } from '../shared.ts'
import type { Steer, SteerInput, SteerResult } from '../server/runtime/protocol.ts'
import type { Execute } from '../server/runtime/execute.ts'
import { entry, transcript } from '../server/runtime/history/types.ts'
import type { Reader, Line } from '../server/runtime/history/types.ts'

const directory = realpathSync(tmpdir())
const target = { id: 'local', agent: 'claude', directory }
function setup(t: TestContext, reader?: Reader) {
  const store = new Store(':memory:', secret())
  const prompts: string[] = []
  const permissions: (string | undefined)[] = []
  const threads: (string | undefined)[] = []
  const finish: ((error?: string) => void)[] = []
  const run: Execute = async (_, p, out, signal) => {
    prompts.push(p.text)
    permissions.push(p.permission)
    threads.push(p.nativeId)
    out.native(p.nativeId || key())
    return new Promise((resolve) => {
      const done = (error?: string) => {
        if (!error) out.finish('reply', '答' + p.text)
        resolve(error)
      }
      finish.push(done)
      signal.addEventListener('abort', () => resolve('中断'), { once: true })
      if (p.text === '审批') out.ask('request', 'Write', { file: 'test' }, () => done())
    })
  }
  const options = {
    roots: [directory],
    files: { claude: 'test' },
    run,
    readers: reader ? { claude: reader } : undefined,
  }
  const rt = new Runtime(store, options)
  const hub = new Hub(store)
  const owner = profile(store.accounts.get('admin')!)
  owner.ids = { feishu: 'owner' }
  hub.saveMember(owner, owner)
  const app = appFor(hub, { runtime: rt })
  const cookies = { egri_native: store.ticket('admin') }
  const create = () => (rt.request({ op: 'spawn', ...target }) as { id: string }).id
  const id = create()
  const send = (text: string, session = id) =>
    rt.request({ op: 'send', id: session, text, delivery: 'queue' })
  const queue = () => rt.detail(id).queue!
  const change = (action: string, item?: string, text?: string) =>
    rt.request({
      op: 'queue',
      id,
      revision: queue().revision,
      action,
      ...(item ? { item } : {}),
      ...(text ? { text } : {}),
    })
  const inbound = (text: string, extra: Partial<Source> = {}) =>
    hub.dispatch({
      platform: 'feishu',
      chat: 'private',
      sender: 'owner',
      group: false,
      mention: false,
      id: key(),
      text,
      ...extra,
    })
  const sent: string[] = []
  hub.send = async (_, text) => {
    sent.push(text)
  }
  t.after(async () => {
    await app.close()
    store.db.close()
  })
  return {
    store,
    rt,
    hub,
    options,
    owner,
    app,
    cookies,
    id,
    prompts,
    permissions,
    threads,
    finish,
    create,
    send,
    queue,
    change,
    inbound,
    sent,
  }
}

test('同会话按顺序续接，队列与历史分离，编辑和置顶不串会话，过期窗口不能修改', async (t) => {
  const { id, rt, create, send, queue, change, finish, prompts, threads } = setup(t)
  send('开工')
  const other = create()
  send('并行', other)
  send('待修改')
  send('优先')
  send('取消')
  const q = queue()
  assert.equal(rt.detail(id).session.queuedCount, 3)
  assert.equal(rt.detail(other).queue, undefined)
  assert.doesNotMatch(JSON.stringify(rt.index()), /待修改/)
  assert.deepEqual(
    rt.detail(id).messages.map((m) => m.text),
    ['开工'],
  )
  change('pause')
  const row = rt.index().sessions.find((s) => s.id === id)
  assert.equal(row?.queuedCount, 3)
  assert.equal(row?.queuePaused, true)
  change('edit', q.items[0].id, '完成')
  change('first', q.items[1].id)
  change('remove', q.items[2].id)
  assert.throws(
    () => rt.request({ op: 'queue', id, revision: q.revision, action: 'remove', item: q.items[1].id }),
    /队列已变化/,
  )
  finish[0]()
  finish[1]()
  await tick()
  assert.deepEqual(prompts, ['开工', '并行'])
  assert.throws(() => rt.request({ op: 'action', id, action: 'archive' }), /队列/)
  change('resume')
  await tick()
  assert.equal(prompts[2], '优先')
  finish[2]()
  await tick()
  assert.equal(prompts[3], '完成')
  finish[3]()
  await tick()
  assert.equal(queue(), undefined)
  assert.deepEqual(threads.slice(2), Array(2).fill(rt.detail(id).session.nativeId))
  assert.deepEqual(
    rt.detail(id).messages.map((m) => m.text),
    ['开工', '答开工', '优先', '答优先', '完成', '答完成'],
  )
})

test('中断、执行失败、拒绝审批均保留未执行消息，显式恢复后才开始，队列有上限', async (t) => {
  const { rt, id, send, queue, change, finish, prompts } = setup(t)
  send('当前')
  send('失败')
  send('审批')
  for (let i = 2; i < queueLimit; i++) send('待办' + i)
  assert.throws(() => send('超量'), /队列已满/)
  rt.request({ op: 'action', id, action: 'abort' })
  await tick()
  assert.ok(queue().paused)
  assert.equal(prompts.length, 1)
  change('resume')
  finish[1]('运行失败')
  await tick()
  assert.match(queue().paused!, /未正常/)
  change('resume')
  rt.request({ op: 'decide', id, request: rt.approvals(id)[0].id, allow: false })
  await tick()
  assert.match(queue().paused!, /拒绝/)
  assert.deepEqual(prompts, ['当前', '失败', '审批'])
})

test('重启不自动重发排队项，恢复后只启动一次并复用原生线程', async (t) => {
  const { store, rt, options, send, id, prompts, threads, finish } = setup(t)
  send('开始')
  send('后续')
  const native = rt.detail(id).session.nativeId
  await rt.shutdown()
  const next = new Runtime(store, options)
  const { queue, messages } = next.detail(id)
  assert.ok(queue?.paused)
  assert.equal(queue.items[0].text, '后续')
  assert.equal(messages.at(-1)?.role, 'error')
  assert.equal(prompts.length, 1)
  const resume = { op: 'queue', id, revision: queue.revision, action: 'resume' }
  next.request(resume)
  assert.throws(() => next.request(resume), /队列/)
  finish[1]()
  await tick()
  assert.deepEqual(prompts, ['开始', '后续'])
  assert.equal(threads[1], native)
  assert.equal(next.detail(id).queue, undefined)
  await next.shutdown()
})

test('网页退出后待执行项不能沿用旧登录，重新确认后恢复', async (t) => {
  const { id, app, cookies, store, finish, queue, prompts } = setup(t)
  const post = (body: object, user = cookies) =>
    app.inject({ method: 'POST', url: '/api/runtime', cookies: user, payload: { id, ...body } })
  for (const text of ['现在', '稍后'])
    assert.equal((await post({ op: 'send', delivery: 'queue', text })).statusCode, 200)
  store.logout(cookies.egri_native)
  finish[0]()
  await tick()
  assert.ok(queue().paused)
  assert.equal(prompts.length, 1)
  const body = { op: 'queue', action: 'resume', revision: queue().revision }
  assert.equal((await post(body)).statusCode, 401)
  assert.equal((await post(body, { egri_native: store.ticket('admin') })).statusCode, 200)
  assert.deepEqual(prompts, ['现在', '稍后'])
})

test('开发接力按消息切换表情，置顶、移除、中断、解绑不会标错任务', async (t) => {
  const { hub, id, inbound, queue, finish, change, prompts } = setup(t)
  const marks: string[] = []
  hub.progressPort = () => ({
    signal: new AbortController().signal,
    render: async () => {
      throw Error('开发会话不发咨询卡片')
    },
    react: (message) => {
      marks.push('start ' + message)
      return { received: true, settle: (ok) => marks.push((ok?.() ? 'done ' : 'clear ') + message) }
    },
  })
  await inbound('!use ' + id)
  await inbound('第一条', { id: 'a' })
  await inbound('第二条', { id: 'b' })
  await inbound('第三条', { id: 'c' })
  await inbound('第四条', { id: 'd' })
  await inbound('!cancel ' + queue().items[2].id)
  await change('first', queue().items[1].id)
  assert.deepEqual(marks, ['start a', 'start b', 'start c', 'start d', 'clear d'])
  finish[0]()
  await tick()
  assert.equal(marks.at(-1), 'done a')
  assert.deepEqual(prompts, ['第一条', '第三条'])
  await inbound('!stop')
  await tick()
  await inbound('!leave')
  assert.deepEqual(marks.slice(5), ['done a', 'clear c', 'clear b'])
})

test('私聊仅能查看和取消本入口的排队项，解绑或撤权阻止迟到指令', async (t) => {
  const { id, inbound, queue, send, finish, prompts, hub, owner, change, sent } = setup(t)
  await inbound('!use ' + id)
  send('执行中')
  send('网页私有草稿')
  const duplicate = { id: key() }
  assert.match(String(await inbound('跟进', duplicate)), /排队/)
  await inbound('跟进', duplicate)
  assert.equal(queue().items.length, 2)
  const list = String(await inbound('!queue'))
  assert.match(list, /跟进/)
  assert.doesNotMatch(list, /网页私有/)
  assert.doesNotMatch(String(await inbound('!history')), /跟进|网页私有/)
  assert.doesNotMatch(String(await inbound('!queue', { group: true })), /跟进/)
  await assert.rejects(inbound('!cancel ' + queue().items[0].id), /确认/)
  assert.match(String(await inbound('!cancel ' + queue().items[1].id)), /移除/)
  await inbound('暂停前')
  await inbound('!pause')
  await assert.rejects(inbound('!continue'), /工作台/)
  await inbound('!leave')
  assert.deepEqual(
    queue().items.map((p) => p.text),
    ['网页私有草稿'],
  )
  await inbound('!use ' + id)
  await inbound('不执行')
  hub.saveMember(owner, { ...owner, ids: {} })
  finish[0]()
  await tick()
  assert.deepEqual(prompts, ['执行中'])
  assert.equal(queue().items.length, 1)
  assert.ok(!sent.some((s) => s.includes('网页私有')))
  change('resume')
  await tick()
  assert.deepEqual(prompts, ['执行中', '网页私有草稿'])
})

test('私聊顺序交接保留来源，暂停和继续仅作用于队列，其他私聊不能恢复队列', async (t) => {
  const { id, rt, inbound, send, finish, queue, prompts } = setup(t)
  await inbound('!use ' + id)
  send('运行')
  await inbound('第二轮')
  await inbound('!pause')
  finish[0]()
  await tick()
  assert.ok(queue().paused)
  assert.match(String(await inbound('!continue')), /恢复/)
  assert.equal(rt.detail(id).messages.at(-1)?.source, 'feishu')
  assert.deepEqual(prompts, ['运行', '第二轮'])
  await inbound('第三轮')
  await inbound('!pause')
  await inbound('!continue', { chat: 'other' })
  finish[1]()
  await tick()
  assert.equal(prompts.length, 2)
  assert.ok(queue().paused)
  assert.match(String(await inbound('!continue')), /恢复/)
  await tick()
  assert.deepEqual(prompts, ['运行', '第二轮', '第三轮'])
  finish[2]()
})

test('导入会话出队前核对历史，期间取消不执行，外部追加不会被覆盖', async (t) => {
  const lines: Line[] = [{ role: 'user', text: '起点', time: 1 }]
  let block = false
  let release = () => {}
  const reader: Reader = {
    async list() {
      return []
    },
    async read(_, id) {
      if (block)
        await new Promise<void>((resolve) => {
          release = resolve
        })
      return transcript(entry(id, '标题', '', 1), lines)
    },
  }
  const { rt, send, prompts, finish } = setup(t, reader)
  const { id } = (await rt.request({ op: 'importNative', ...target, nativeId: 'imported' })) as {
    id: string
  }
  rt.request({ op: 'action', id, action: 'resume' })
  await send('现在', id)
  await send('不要执行', id)
  await send('核对后再执行', id)
  lines.push({ role: 'user', text: '现在', time: 2 }, { role: 'agent', text: '答现在', time: 3 })
  block = true
  finish[0]()
  await tick()
  const q = rt.detail(id).queue!
  rt.request({ op: 'queue', id, revision: q.revision, action: 'remove', item: q.items[0].id })
  lines.push({ role: 'user', text: 'CLI 新内容', time: 4 })
  block = false
  release()
  await tick()
  assert.match(rt.detail(id).queue?.paused ?? '', /新消息/)
  assert.deepEqual(prompts, ['现在'])
  await rt.request({ op: 'syncNative', id })
  rt.request({ op: 'queue', id, revision: rt.detail(id).queue!.revision, action: 'resume' })
  await tick()
  assert.deepEqual(prompts, ['现在', '核对后再执行'])
})

test('新增私聊关联使网页旧版恢复指令失效，重复绑定同一私聊保留队列', async (t) => {
  const { id, rt, inbound, send, finish, queue, prompts, change } = setup(t)
  send('先做')
  send('需要核对接收者')
  change('pause')
  const revision = queue().revision
  await inbound('!use ' + id)
  assert.match(queue().paused!, /私聊/)
  assert.throws(() => rt.request({ op: 'queue', id, action: 'resume', revision }), /队列已变化/)
  await inbound('下一条')
  const current = queue().revision
  await inbound('!use ' + id)
  assert.equal(queue().revision, current)
  finish[0]()
  await tick()
  assert.deepEqual(prompts, ['先做'])
  change('resume')
  await tick()
  assert.deepEqual(prompts, ['先做', '需要核对接收者'])
  finish[1]()
  await tick()
  assert.deepEqual(prompts, ['先做', '需要核对接收者', '下一条'])
})

test('Full Access 不授予已排队的网页消息，也不传给私聊接力队列', async (t) => {
  const { rt, id, inbound, finish, permissions, send, change, queue } = setup(t)
  const elevate = () =>
    rt.request({ op: 'change', id, field: 'permission', value: 'full-access', confirmFullAccess: true })
  send('网页')
  send('暂缓')
  change('pause')
  finish[0]()
  await tick()
  assert.throws(elevate, /队列/)
  change('remove', queue().items[0].id)
  elevate()
  await inbound('!use ' + id)
  rt.request({ op: 'send', id, text: '网页已确认', fullAccess: true })
  await inbound('接力')
  assert.equal(queue().items[0].source, 'feishu')
  finish[1]()
  await tick()
  assert.deepEqual(permissions, ['default', 'full-access', 'default'])
  finish[2]()
  await tick()
  assert.equal(rt.detail(id).session.permission, 'full-access')
})

function force(rt: Runtime, id: string, index: number) {
  const { queue, session } = rt.detail(id)
  return {
    op: 'queue',
    id,
    revision: queue!.revision,
    item: queue!.items[index].id,
    action: 'force',
    interrupt: session.runningTurn ?? null,
    ...(session.permission === 'full-access' && { fullAccess: true }),
  }
}

test('立即发送只取选中项，先关闭旧审批，保留其他消息的顺序与暂停状态', async (t) => {
  const { rt, id, send, queue, prompts, finish, threads, store, change } = setup(t)
  send('审批')
  const approval = rt.approvals(id)[0].id
  const nativeId = rt.detail(id).session.nativeId
  send('A')
  send('B')
  send('C')
  const command = force(rt, id, 1)
  const pending = rt.request(command)
  assert.equal(rt.approvals(id).length, 0)
  assert.throws(() => rt.request(command), /核对排队消息/)
  await pending
  assert.deepEqual(prompts, ['审批', 'B'])
  assert.equal(threads[1], nativeId)
  assert.ok(queue().paused)
  assert.deepEqual(
    queue().items.map((x) => x.text),
    ['A', 'C'],
  )
  assert.throws(() => rt.request({ op: 'decide', id, request: approval, allow: true }), /失效|不存在/)
  await assert.rejects(async () => rt.request(command), /队列已变化/)
  assert.equal(
    store.db.prepare('SELECT state FROM calls WHERE job=?').get(command.interrupt!)?.state,
    'interrupted',
  )
  finish[1]()
  await tick()
  assert.equal(prompts.length, 2)
  await rt.request(force(rt, id, 1))
  finish[2]()
  await tick()
  assert.deepEqual(prompts, ['审批', 'B', 'C'])
  assert.ok(queue().paused)
  change('resume')
  assert.deepEqual(prompts, ['审批', 'B', 'C', 'A'])
  assert.equal(queue(), undefined)
})

test('旧页面、错误来源、权限或预算变化不能中断当前任务', async (t) => {
  const { rt, id, send, queue, prompts, store, app, cookies } = setup(t)
  send('审批')
  send('A')
  const stale = force(rt, id, 0)
  send('B')
  const body = force(rt, id, 0)
  const post = (payload: object) => app.inject({ method: 'POST', url: '/api/runtime', cookies, payload })
  assert.equal((await post(stale)).statusCode, 409)
  for (const invalid of [{ interrupt: null }, { interrupt: id }, { fullAccess: true }, { item: id }])
    assert.equal((await post({ ...body, ...invalid })).statusCode, 409)
  assert.equal((await post({ ...body, interrupt: undefined })).statusCode, 400)
  assert.throws(() => rt.request(body, undefined, 'feishu'), /工作台/)
  store.ledger.configure('dev', { ...store.ledger.budget('dev'), paused: true })
  assert.equal((await post(body)).statusCode, 429)
  assert.equal(queue().revision, body.revision)
  assert.equal(rt.approvals(id).length, 1)
  assert.deepEqual(prompts, ['审批'])
})

test('立即发送等待 CLI 退出，期间退出登录或事后编辑均不执行旧请求，保留待发项', async (t) => {
  const { rt, id, send, options, queue, change, store, cookies, app } = setup(t)
  let release = () => {}
  let aborted = () => {}
  const stopping = new Promise<void>((resolve) => {
    aborted = resolve
  })
  let calls = 0
  options.run = async (_file, p, out, signal) => {
    calls++
    out.native('thread')
    if (p.text !== '运行中') return
    return new Promise((resolve) => {
      release = () => resolve('已退出')
      signal.addEventListener('abort', aborted, { once: true })
    })
  }
  send('运行中')
  send('先不要执行')
  const payload = force(rt, id, 0)
  const pending = app
    .inject({ method: 'POST', url: '/api/runtime', cookies, payload })
    .then((r) => r.statusCode)
  await stopping
  assert.equal(calls, 1)
  assert.equal(queue().items.length, 1)
  store.logout(cookies.egri_native)
  release()
  assert.equal(await pending, 401)
  assert.equal(calls, 1)
  assert.ok(queue().paused)
  assert.equal(queue().items[0].id, payload.item)
  change('edit', payload.item, '改写')
  await assert.rejects(async () => rt.request(payload), /队列已变化/)
  await rt.request(force(rt, id, 0))
  assert.equal(calls, 2)
})

test('立即发送飞书消息仍按原入口权限执行，保持来源，解绑后不可发送', async (t) => {
  const { rt, id, inbound, queue, prompts, permissions } = setup(t)
  rt.request({ op: 'change', id, field: 'permission', value: 'full-access', confirmFullAccess: true })
  await inbound('!use ' + id)
  rt.request({ op: 'send', id, text: '网页', fullAccess: true })
  await inbound('先保留')
  await inbound('紧急')
  await rt.request(force(rt, id, 1))
  assert.deepEqual(prompts, ['网页', '紧急'])
  assert.deepEqual(permissions, ['full-access', 'default'])
  assert.equal(rt.detail(id).messages.at(-1)?.source, 'feishu')
  const later = force(rt, id, 0)
  await inbound('!leave')
  assert.equal(queue(), undefined)
  await assert.rejects(async () => rt.request(later), /队列已变化/)
  assert.equal(rt.detail(id).session.runningTurn, later.interrupt)
})

test('图片失效时不停止当前任务，选择另一条保留原附件，事务失败不会丢项', async (t) => {
  const { rt, id, send, store, prompts, queue } = setup(t)
  send('审批')
  for (const text of ['失效', '正常']) {
    const image = store.images.put(id, { mime: 'image/png', bytes: Buffer.from(text) })
    rt.request({ op: 'send', id, text, delivery: 'queue', imageIds: [image] })
  }
  const images = queue().items.map((x) => x.imageIds!)
  store.db.prepare('DELETE FROM egri_images WHERE id=?').run(images[0][0])
  await assert.rejects(async () => rt.request(force(rt, id, 0)), /图片/)
  assert.equal(rt.approvals(id).length, 1)
  store.db.exec(`CREATE TRIGGER fail_insert BEFORE INSERT ON runtime_messages
    WHEN json_extract(NEW.json,'$.role')='user' BEGIN SELECT RAISE(ABORT,'blocked'); END`)
  await assert.rejects(async () => rt.request(force(rt, id, 1)), /blocked/)
  assert.ok(queue().paused)
  assert.equal(queue().items.length, 2)
  assert.equal(store.ledger.report('dev').today.n, 1)
  assert.deepEqual(prompts, ['审批'])
  store.db.exec('DROP TRIGGER fail_insert')
  await rt.request(force(rt, id, 1))
  assert.deepEqual(rt.detail(id).messages.at(-1)?.imageIds, images[1])
  assert.deepEqual(prompts, ['审批', '正常'])
})

test('立即发送导入的会话仍核对历史，核对期间撤回选中项不执行', async (t) => {
  const lines: Line[] = [{ role: 'user', text: '原文', time: 1 }]
  let release = () => {}
  let block = false
  const reader: Reader = {
    async list() {
      return []
    },
    async read(_, id) {
      if (block)
        await new Promise<void>((resolve) => {
          release = resolve
        })
      return transcript(entry(id, '标题', '', 1), lines)
    },
  }
  const { rt, send, prompts } = setup(t, reader)
  const { id } = (await rt.request({ op: 'importNative', ...target, nativeId: 'live' })) as { id: string }
  rt.request({ op: 'action', id, action: 'resume' })
  await send('当前', id)
  await send('保留', id)
  await send('撤回', id)
  lines.push({ role: 'user', text: '当前', time: 2 })
  block = true
  const cmd = force(rt, id, 1)
  const pending = rt.request(cmd)
  await tick()
  rt.request({ op: 'queue', id, item: cmd.item, action: 'remove', revision: rt.detail(id).queue!.revision })
  release()
  await assert.rejects(async () => pending, /队列已变化/)
  block = false
  lines.push({ role: 'user', text: '外部修改', time: 3 })
  await assert.rejects(async () => rt.request(force(rt, id, 0)), /新消息/)
  assert.deepEqual(prompts, ['当前'])
  assert.equal(rt.detail(id).queue!.items[0].text, '保留')
})

test('从队列中间立即发送时仅关联对应交接，来源失效不影响当前轮次', async (t) => {
  const { rt, hub, id, store, send, owner, queue } = setup(t)
  const bot = hub.saveBot(owner, {
    id: '',
    name: '测试',
    enabled: true,
    users: [],
    rules: [],
    skills: [],
    prompt: '',
    backend: 'faq',
  })
  const source = hub.create(owner, { bot: bot.id })
  send('审批')
  send('原队首')
  send('选中')
  const refs = queue().items.map((item) => {
    const ref = addWork(store, {
      bot: bot.id,
      target: id,
      source: source.id,
      epoch: source.codeVersion,
      route: routeKey(rt.detail(id).session),
    })
    store.work.put({ ...store.work.get(ref)!, state: 'queued', item: item.id })
    return ref
  })
  store.sessions.put({ ...source, archived: true })
  await assert.rejects(async () => rt.request(force(rt, id, 1)), /原任务/)
  assert.equal(rt.approvals(id).length, 1)
  store.sessions.put(source)
  await rt.request(force(rt, id, 1))
  assert.equal(store.work.get(refs[1])!.turn, rt.detail(id).session.runningTurn)
  assert.equal(store.work.get(refs[0])!.state, 'queued')
  assert.equal(store.work.get(refs[0])!.item, queue().items[0].id)
})

test('中断后服务关闭不会补发立即发送请求，重启后可以单独确认', async (t) => {
  const { rt, id, send, queue, prompts, store, options } = setup(t)
  send('进行中')
  send('保留')
  send('稍后确认')
  const old = force(rt, id, 1)
  const pending = rt.request(old)
  const stopped = rt.shutdown()
  await assert.rejects(async () => pending, /关闭/)
  await stopped
  assert.ok(queue().paused)
  const next = new Runtime(store, options)
  try {
    await assert.rejects(async () => next.request(old), /队列已变化/)
    assert.deepEqual(prompts, ['进行中'])
    await next.request(force(next, id, 1))
    assert.deepEqual(prompts, ['进行中', '稍后确认'])
    assert.ok(next.detail(id).queue?.paused)
    assert.equal(next.detail(id).queue!.items[0].text, '保留')
  } finally {
    await next.shutdown()
  }
})

function steering(t: TestContext, waitForTool = false) {
  const base = setup(t)
  const { rt, id, options, send, queue } = base
  const start = options.run
  const inputs: SteerInput[] = []
  const receipts: ((r: SteerResult) => void)[] = []
  let ready!: () => void
  const write: Steer = (input, ack) => {
    inputs.push(input)
    receipts.push(ack)
  }
  options.run = async (file, p, out, signal) => {
    const running = start(file, p, out, signal)
    ready = () => out.steering!(write)
    out.steering!(waitForTool ? 'tool' : write)
    return running
  }
  const insert = (index = 0) => ({
    op: 'queue',
    action: 'steer',
    id,
    turn: rt.detail(id).session.runningTurn,
    revision: queue().revision,
    item: queue().items[index].id,
  })
  return { ...base, send, inputs, receipts, insert, ready: () => ready() }
}

test('插入第二条不打断审批，不启动新进程，收到确认才消费且保留队首与新到消息', async (t) => {
  const { rt, id, send, queue, change, finish, inputs, receipts, insert, prompts, store } = steering(t)
  send('审批')
  const request = rt.approvals(id)[0].id
  send('顺序一')
  const pic = store.images.put(id, { mime: 'image/png', bytes: Buffer.from('x') })
  rt.request({ op: 'send', id, delivery: 'queue', text: '另一条', imageIds: [pic] })
  assert.throws(() => rt.request(insert(1)), /仅支持追加文字/)
  change('remove', queue().items[1].id)
  send('补充')
  const cmd = insert(1)
  for (const extra of [{ turn: id }, { revision: id }, { fullAccess: true }, { item: id }])
    assert.throws(() => rt.request({ ...cmd, ...extra }))
  assert.throws(() => rt.request(cmd, undefined, 'feishu'), /工作台/)
  rt.request(cmd)
  assert.equal(queue().steering?.state, 'sending')
  assert.throws(() => rt.request(cmd), /队列已变化/)
  assert.throws(() => rt.request(insert(0)), /正在插入/)
  assert.throws(() => change('remove', cmd.item), /正在插入/)
  assert.equal(rt.detail(id).messages.filter((m) => m.role === 'user').length, 1)
  send('顺序二')
  assert.deepEqual(
    inputs.map((x) => x.text),
    ['补充'],
  )
  receipts[0]('accepted')
  receipts[0]('accepted')
  assert.equal(rt.approvals(id)[0].id, request)
  assert.equal(rt.detail(id).session.runningTurn, cmd.turn)
  assert.deepEqual(
    queue().items.map((i) => i.text),
    ['顺序一', '顺序二'],
  )
  assert.equal(queue().paused, undefined)
  assert.equal(store.ledger.report('dev').today.n, 1)
  assert.equal(rt.detail(id).messages.at(-1)?.steeredInto, cmd.turn)
  rt.request({ op: 'decide', id, request, allow: true })
  await tick()
  finish[1]()
  await tick()
  assert.deepEqual(prompts, ['审批', '顺序一', '顺序二'])
})

test('等待工具期间可以撤回，过期登录不会把旧指令交给 Claude', async (t) => {
  const { rt, send, queue, change, ready, inputs, insert, prompts } = steering(t, true)
  send('开始')
  send('撤回')
  send('过期')
  rt.request(insert())
  assert.equal(queue().steering?.state, 'waiting')
  change('remove', queue().items[0].id)
  let authorized = true
  rt.request(insert(), () => assert.ok(authorized))
  authorized = false
  ready()
  assert.deepEqual(inputs, [])
  assert.ok(queue().paused)
  assert.deepEqual(prompts, ['开始'])
  assert.equal(queue().items[0].text, '过期')
})

test('本轮无工具或 CLI 明确拒绝时暂停，拒绝追加不会自动中断或启动下一轮', async (t) => {
  for (const waiting of [true, false]) {
    const { rt, id, send, queue, finish, insert, receipts, prompts } = steering(t, waiting)
    send('先做')
    send('补充')
    rt.request(insert())
    if (!waiting) receipts[0]('rejected')
    assert.equal(rt.detail(id).session.thinking, true)
    finish[0]()
    await tick()
    assert.deepEqual(prompts, ['先做'])
    assert.ok(queue().paused)
    assert.equal(queue().steering, undefined)
    assert.equal(rt.detail(id).messages.at(-1)?.text, '答先做')
  }
})

test('回执丢失、保存失败或崩溃恢复时必须核对，禁止自动重放', async (t) => {
  for (const fail of ['lost', 'db', 'restart']) {
    const { rt, id, send, queue, finish, insert, receipts, prompts, store, options, change } = steering(t)
    send('先做')
    send('待确认')
    send('其他')
    rt.request(insert())
    if (fail === 'db') {
      store.db.exec(`CREATE TRIGGER drop_steer BEFORE INSERT ON runtime_messages
        WHEN json_extract(NEW.json,'$.steeredInto') IS NOT NULL BEGIN SELECT RAISE(ABORT,'failed'); END`)
      receipts[0]('accepted')
    }
    if (fail === 'restart') {
      const next = new Runtime(store, options)
      assert.equal(next.detail(id).queue?.steering?.state, 'unknown')
      await next.shutdown()
    }
    finish[0]()
    await tick()
    receipts[0]('accepted')
    assert.ok(queue().paused)
    assert.equal(queue().steering?.state, 'unknown')
    assert.throws(() => change('resume'), /核对/)
    assert.deepEqual(prompts, ['先做'])
    change('remove', queue().items[0].id)
    change('resume')
    assert.deepEqual(prompts, ['先做', '其他'])
  }
})

test('飞书指令不能插入网页 Full Access 轮次，同权限追加保留来源与两条消息的表情', async (t) => {
  const { rt, id, hub, queue, inbound, insert, receipts, finish } = steering(t)
  const marks: string[] = []
  hub.progressPort = () => ({
    signal: new AbortController().signal,
    render: async () => {
      throw Error('不发卡片')
    },
    react: (msg) => ({ received: true, settle: (ok) => marks.push(msg + ':' + !!ok?.()) }),
  })
  rt.request({ op: 'change', id, field: 'permission', value: 'full-access', confirmFullAccess: true })
  await inbound('!use ' + id)
  rt.request({ op: 'send', id, text: '网页', fullAccess: true })
  await inbound('私聊', { id: 'x' })
  assert.throws(() => rt.request({ ...insert(), fullAccess: true }), /权限不同/)
  assert.equal(queue().items.length, 1)
  finish[0]()
  await tick()
  await inbound('追加', { id: 'y' })
  rt.request({ ...insert(), fullAccess: true })
  receipts[0]('accepted')
  assert.equal(rt.detail(id).messages.at(-1)?.source, 'feishu')
  finish[1]()
  await tick()
  assert.ok(marks.includes('x:true') && marks.includes('y:true'))
})

test('插入关联的交接任务读取本轮最后答复，RPC 超时等待核对不触发额外执行', async (t) => {
  const { rt, id, send, hub, owner, store, insert, receipts, queue, finish, prompts } = steering(t)
  const bot = hub.saveBot(owner, {
    id: '',
    name: '测试',
    enabled: true,
    users: [],
    rules: [],
    skills: [],
    prompt: '',
    backend: 'faq',
  })
  const source = hub.create(owner, { bot: bot.id })
  send('开始')
  send('要点')
  const ref = addWork(store, {
    bot: bot.id,
    target: id,
    source: source.id,
    route: routeKey(rt.detail(id).session),
  })
  store.work.put({ ...store.work.get(ref)!, state: 'queued', item: queue().items[0].id })
  rt.request(insert())
  receipts[0]('accepted')
  assert.equal(store.work.get(ref)?.turn, rt.detail(id).session.runningTurn)
  finish[0]()
  await tick()
  assert.equal(workAnswer(store, store.work.get(ref)!), '答开始')
  send('下一轮')
  send('无回执')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  rt.request(insert())
  t.mock.timers.tick(30001)
  assert.equal(queue().steering?.state, 'unknown')
  assert.equal(rt.detail(id).session.thinking, true)
  receipts[1]('accepted')
  finish[1]()
  await tick()
  assert.equal(workAnswer(store, store.work.get(ref)!), '答开始')
  assert.deepEqual(prompts, ['开始', '下一轮'])
})

test('旧版 Claude 空结果按该条消息与实际零用量识别，查看会话不会重发', async (t) => {
  const { id, rt, options, send, store, prompts } = setup(t)
  options.run = async (_, p, out) => {
    prompts.push(p.text)
    out.native('claude-test')
    out.usage({ input: 0, output: 0 })
    return undefined
  }
  send('仅保留这条旧消息')
  await tick()
  const detail = rt.detail(id)
  assert.equal(detail.missingReply, true)
  assert.equal(detail.messages.at(-1)?.text, '仅保留这条旧消息')
  store.db.prepare('UPDATE calls SET output=1 WHERE session=?').run(id)
  assert.equal(rt.detail(id).missingReply, undefined)
  store.db.prepare("UPDATE calls SET output=0,job='another' WHERE session=?").run(id)
  assert.equal(rt.detail(id).missingReply, undefined)
  assert.deepEqual(prompts, ['仅保留这条旧消息'])
})
