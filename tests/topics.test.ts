import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { topicFixture } from './topic-fixture.ts'

test('网页手动开启，两个会话同时回复不同私聊话题，停用期间不补发，重开和重启沿用原话题', async (t) => {
  const f = await topicFixture()
  t.after(f.close)
  const { create, send, request, enable, receive, replies, roots, runtime, hub, event } = f
  const a = create(),
    b = create()
  await send(a, '启用前')
  assert.equal((await request(enable(a))).statusCode, 200)
  await request(enable(a))
  await request(enable(b))
  assert.equal(runtime.detail(a).session.topics?.feishu, 'waiting')
  assert.equal(roots.length, 0)
  await Promise.all([send(a, '网页甲'), send(b, '网页乙')])
  assert.equal(roots.length, 2)
  assert.ok(roots.every((r) => r.receiver === 'ou_owner' && r.type === 'open_id' && r.uuid))
  const root = roots.find((r) => r.heading.includes('网页甲'))!.id
  const other = roots.find((r) => r.heading.includes('网页乙'))!.id
  const lines = () => replies.filter((r) => r.root === root).map((r) => r.text)
  assert.deepEqual(lines(), ['答复 网页甲'])
  assert.ok(replies.every((r) => r.tag === 'md' && r.title === 'Claude Code'))
  assert.equal(runtime.detail(a).session.topics?.feishu, 'ready')
  const msg = event(root, '手机甲')
  await Promise.all([hub.inbound(msg), hub.inbound(msg), receive(other, '手机乙', { root: undefined })])
  await tick()
  assert.equal(f.calls.length, 5)
  assert.equal(lines().at(-1), '答复 手机甲')
  assert.deepEqual(
    replies.filter((r) => r.root === other).map((r) => r.text),
    ['答复 网页乙', '答复 手机乙'],
  )
  assert.equal(runtime.detail(a).messages.find((m) => m.text === '手机甲')?.source, 'feishu')
  await receive(root, '!history')
  assert.doesNotMatch(lines().at(-1)!, /启用前|草稿|不应发送|网页乙/)
  await request({ op: 'unlink', id: a, platform: 'feishu' })
  await send(a, '关闭时')
  await receive(root, '撤权后')
  assert.ok(!f.calls.some((c) => c.text === '撤权后'))
  await request(enable(a))
  await receive(root, '迟到事件', { created: 1 })
  assert.ok(!f.calls.some((c) => c.text === '迟到事件'))
  await send(a, '重开后')
  await receive(root, '!history')
  assert.doesNotMatch(lines().at(-1)!, /关闭时|网页甲|手机甲/)
  assert.equal(roots.length, 2)
  assert.ok(!JSON.stringify({ roots, replies }).match(/关闭时|启用前/))
  const n = replies.length
  await f.app.close()
  const next = await f.boot()
  try {
    assert.equal(replies.length, n)
    await next.send(a, '重启后')
    assert.equal(roots.length, 2)
    assert.equal(lines().at(-1), '答复 重启后')
    assert.ok(replies.every((r) => r.thread))
    assert.deepEqual(f.main, [])
    await next.receive(root, '!leave')
    assert.deepEqual(next.runtime.detail(a).session.links, [])
    assert.deepEqual(next.runtime.detail(b).session.links, ['feishu'])
  } finally {
    await next.app.close()
  }
})

test('审批限本人且必须匹配平台、私聊、话题和请求，主私聊不被接管', async (t) => {
  const f = await topicFixture()
  t.after(f.close)
  const { send, create, request, enable, receive, runtime, hub, roots, replies } = f
  const a = create(),
    b = create()
  await request(enable(a))
  await request(enable(b))
  await send(a, '审批')
  await send(b, '其他会话')
  const root = roots[0].id
  const approval = runtime.approvals(a)[0].id
  const command = '!approve ' + approval
  assert.equal(f.cards[0].root, root)
  assert.match(f.cards[0].content, /待审批.*Edit.*note.txt.*允许一次.*拒绝/)
  await receive(root, '!status')
  assert.ok(replies.at(-1)!.root === root && replies.at(-1)!.text.includes(approval))
  await receive(root, command, { sender: 'other' })
  await receive(root, command, { chat: 'wrong' })
  await receive(root, command, { group: true, mention: true })
  await receive(root, command, { threadId: 'wrong' })
  await receive(roots[1].id, command)
  assert.equal(runtime.approvals(a).length, 1)
  await receive(root, command)
  assert.equal(runtime.approvals(a).length, 0)
  assert.ok(replies.some((r) => r.root === root && r.text === '答复 审批'))
  const bot = hub.saveBot(f.admin, {
    id: '',
    backend: 'faq',
    enabled: true,
    users: [],
    name: '问答',
    prompt: '',
    rules: [],
    skills: [{ name: '普通', content: '私聊咨询' }],
  })
  hub.platformBots.feishu = bot.id
  await receive(root, '普通', { root: undefined, threadId: undefined })
  assert.equal(f.calls.length, 2)
  assert.ok(f.store.sessions.all().some((s) => s.bot === bot.id))
  assert.deepEqual(runtime.detail(a).session.links, ['feishu'])
  await receive(root, '继续')
  assert.equal(f.calls.at(-1)?.text, '继续')
  assert.equal(f.calls.at(-1)?.native, runtime.detail(a).session.nativeId)
  assert.equal(replies.at(-1)?.root, root)
})

test('本人、平台和会话校验在服务端生效，撤权后不得发送迟到的正文或恢复旧话题', async (t) => {
  const f = await topicFixture()
  t.after(f.close)
  const { request, enable, create, hub, admin, store, flags, send, runtime, roots, replies } = f
  const id = create()
  const guest = hub.saveMember(admin, { id: '', name: '成员', role: 'member', enabled: true, ids: {} }).id
  assert.equal((await request(enable(id), { egri_native: store.ticket(guest) })).statusCode, 403)
  assert.equal((await request({ ...enable(id), sender: 'other' })).statusCode, 403)
  assert.equal((await request({ ...enable(id), revision: 'stale' })).statusCode, 409)
  assert.equal((await request({ ...enable(id), chat: 'group' })).statusCode, 400)
  assert.throws(() => runtime.request(enable(id), () => {}, 'feishu'), /工作台/)
  let release!: () => void
  flags.wait = new Promise<void>((resolve) => {
    release = resolve
  })
  await request(enable(id))
  await send(id, '开始')
  assert.equal(roots.length, 1)
  hub.saveMember(admin, { ...admin, ids: {} })
  release()
  await tick()
  assert.equal(replies.length, 0)
  assert.deepEqual(runtime.detail(id).session.links, [])
  hub.saveMember(admin, admin)
  await request(enable(id))
  await send(id, '重新登记')
  assert.equal(roots.length, 2)
  await request({ op: 'action', action: 'archive', id })
  assert.equal((await request(enable(id))).statusCode, 409)
  assert.deepEqual(runtime.detail(id).session.links, [])
})

test('同会话长消息串行分段，话题失败不回退到主私聊', async (t) => {
  const f = await topicFixture()
  t.after(f.close)
  const id = f.create()
  await f.request(f.enable(id))
  f.flags.fail = true
  await f.send(id, '不能落到主私聊')
  assert.equal(f.runtime.detail(id).session.topics?.feishu, 'failed')
  assert.deepEqual(f.main, [])
  f.flags.fail = false
  const text = '例🌙'.repeat(9500)
  await f.send(id, text)
  assert.ok(f.replies.length >= 6)
  assert.ok(f.replies.every((r) => r.tag === 'md' && !/[\uD800-\uDFFF]/u.test(r.text)))
  assert.equal(f.replies.map((r) => r.text).join(''), text + '答复 ' + text)
  assert.equal(f.roots.length, 1)
  assert.equal(f.runtime.detail(id).session.topics?.feishu, 'ready')
})

test('流式输出中途开启，只发新增后缀，历史指令无法取回此前的草稿和提问', async (t) => {
  let finish!: () => void
  const f = await topicFixture(async (_file, _p, out) => {
    out.native('native')
    out.delta('stream', '早期内容')
    await new Promise<void>((resolve) => {
      finish = resolve
    })
    out.delta('stream', '后半段')
    out.finish('stream')
    return undefined
  })
  t.after(f.close)
  const id = f.create()
  await f.send(id, '旧提问')
  await f.request(f.enable(id))
  finish()
  await tick()
  assert.equal(f.roots.length, 1)
  assert.equal(f.replies[0].title, 'Claude Code（续）')
  assert.equal(f.replies[0].text, '后半段')
  await f.receive(f.roots[0].id, '!history')
  assert.doesNotMatch(JSON.stringify([f.roots, f.replies]), /早期内容|旧提问/)
})

test('创建话题时关闭再开启，不补发旧正文、不重复创建，切换应用后删除所有话题地址', async (t) => {
  const f = await topicFixture()
  t.after(f.close)
  const id = f.create()
  let release!: () => void
  f.flags.wait = new Promise<void>((resolve) => {
    release = resolve
  })
  await f.request(f.enable(id))
  await f.send(id, '创建中')
  await f.request({ op: 'unlink', id, platform: 'feishu' })
  await f.request(f.enable(id))
  release()
  await tick()
  assert.equal(f.replies.length, 0)
  await f.send(id, '当前消息')
  assert.equal(f.roots.length, 1)
  assert.deepEqual(
    f.replies.map((r) => r.text),
    ['当前消息', '答复 当前消息'],
  )
  await f.send(id, 'password=example-only')
  assert.doesNotMatch(JSON.stringify(f.replies), /example-only/)
  f.hub.changePlatform('feishu', undefined, true)
  assert.deepEqual(f.runtime.detail(id).session.links, [])
  assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM runtime_private_topics').get()!.n, 0)
})
