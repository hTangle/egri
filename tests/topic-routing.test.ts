import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { fromFeishu } from '../server/platforms.ts'
import { key } from '../server/store.ts'
import { topicFixture } from './topic-fixture.ts'

type Fixture = Awaited<ReturnType<typeof topicFixture>>

function message(text: string, refs: { root_id?: string; parent_id?: string; thread_id?: string } = {}) {
  return fromFeishu(
    {
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: {
        message_id: key(),
        chat_type: 'p2p',
        chat_id: 'oc_private',
        message_type: 'text',
        content: JSON.stringify({ text }),
        ...refs,
      },
    },
    'bot',
  )!
}

function bindBot(f: Fixture) {
  f.hub.personal = async () => ({ answer: '机器人答复' })
  const bot = f.hub.saveBot(f.admin, {
    id: '',
    backend: 'personal',
    enabled: true,
    users: [],
    name: '普通私聊',
    prompt: '',
    rules: [],
    skills: [{ name: '咨询', content: '机器人答复' }],
  })
  f.hub.platformBots.feishu = bot.id
}

async function start(f: Fixture, question: string) {
  const id = f.create()
  await f.request(f.enable(id))
  await f.send(id, question)
  const root = f.roots.at(-1)!.id
  return { id, root, parent: f.replyIds.at(-1)!, thread: 'omt_' + root }
}

test('同一私聊中的两个开发话题和机器人隔离，引用助手消息仍续接原生会话', async (t) => {
  const f = await topicFixture()
  t.after(f.close)
  bindBot(f)
  const a = await start(f, '网页甲')
  const b = await start(f, '网页乙')
  await f.hub.inbound(message('普通咨询'))
  await tick()
  assert.equal(f.store.sessions.all().length, 1)
  const botHistory = () => f.store.history(f.store.sessions.all()[0].id).map((m) => m.body)
  assert.ok(botHistory().includes('普通咨询'))
  await f.hub.inbound(message('引用机器人咨询', { root_id: 'normal', parent_id: 'normal' }))
  await tick()
  assert.ok(botHistory().includes('引用机器人咨询'))
  const before = botHistory()
  const n = f.main.length
  await f.hub.inbound(message('续接甲', { parent_id: a.parent }))
  await f.hub.inbound(message('续接乙', { thread_id: b.thread }))
  await f.hub.inbound(message('再问甲', { root_id: a.root, parent_id: a.parent, thread_id: a.thread }))
  await tick()
  assert.deepEqual(
    f.calls.slice(2).map((c) => c.text),
    ['续接甲', '续接乙', '再问甲'],
  )
  assert.deepEqual(
    f.calls.slice(2).map((c) => c.native),
    [a, b, a].map((s) => f.runtime.detail(s.id).session.nativeId),
  )
  assert.deepEqual(
    f.replies.slice(2).map((r) => r.root),
    [a.root, b.root, a.root],
  )
  assert.deepEqual(botHistory(), before)
  assert.equal(f.main.length, n)
})

test('私聊话题地址未知、矛盾、无权、过期或已关闭时不走机器人，也不往主私聊发错误', async (t) => {
  const f = await topicFixture()
  t.after(f.close)
  bindBot(f)
  const a = await start(f, '网页甲')
  const b = await start(f, '网页乙')
  await f.receive(a.root, '错发者', { sender: 'other' })
  await f.receive(a.root, '错窗口', { chat: 'elsewhere' })
  await f.receive(a.root, '错话题', { threadId: b.thread })
  await f.receive('unknown', '未知话题')
  await f.receive('unknown', '!status')
  await f.receive(a.root, '过期', { created: 1 })
  await f.hub.inbound(message('未知根', { root_id: 'unknown' }))
  await f.hub.inbound(message('未知父消息', { parent_id: 'missing' }))
  await f.hub.inbound(message('冲突引用', { thread_id: b.thread, parent_id: a.parent }))
  await f.hub.inbound(
    message('根消息与引用不一致', { root_id: b.root, thread_id: b.thread, parent_id: a.parent }),
  )
  await f.request({ op: 'unlink', id: a.id, platform: 'feishu' })
  await f.receive(a.root, '已关闭')
  await f.hub.inbound(message('关闭后引用', { parent_id: a.parent }))
  await tick()
  assert.equal(f.store.sessions.all().length, 0)
  assert.equal(f.calls.length, 2)
  assert.equal(f.replies.length, 2)
  assert.deepEqual(f.main, [])
})

test('重启后仍能引用之前的开发答复，错误指令、状态与队列确认只回复原话题', async (t) => {
  const f = await topicFixture()
  const a = await start(f, '网页甲')
  await f.app.close()
  const next = await f.boot()
  t.after(async () => {
    await next.app.close()
    await f.close()
  })
  await next.hub.inbound(message('!status', { parent_id: a.parent }))
  await next.receive(a.root, '!approve expired')
  await next.receive(a.root, '审批')
  await next.receive(a.root, '继续排队')
  await next.receive(a.root, '!queue')
  await next.receive(a.root, '!reject ' + next.runtime.approvals(a.id)[0].id)
  await tick()
  assert.match(f.replies[1].text, /开发会话/)
  assert.match(f.replies[2].text, /审批可能已失效/)
  assert.ok(f.replies.some((r) => r.text.includes('已排队')))
  assert.ok(f.replies.some((r) => r.text.includes('继续排队')))
  assert.ok(f.replies.every((r) => r.root === a.root && r.thread))
  assert.deepEqual(f.main, [])
})

test('话题 A 的处理等待期间，话题 B 与普通私聊各自接收。排队事件不能越过重新开启', async (t) => {
  const f = await topicFixture()
  t.after(f.close)
  bindBot(f)
  const a = await start(f, '网页甲')
  const b = await start(f, '网页乙')
  const route = f.hub.native!.routeTopic.bind(f.hub.native!)
  let release!: () => void
  const waiting = new Promise<void>((resolve) => {
    release = resolve
  })
  f.hub.native!.routeTopic = (event) => {
    const destination = route(event)
    if (destination && event.text === '等待') return { ...destination, receive: () => waiting }
    return destination
  }
  const blocked = f.hub.inbound(message('等待', { thread_id: a.thread }))
  const queued = f.hub.inbound(message('旧话题排队', { parent_id: a.parent }))
  const other = f.hub.inbound(message('继续乙', { root_id: b.root }))
  const direct = f.hub.inbound(message('主私聊咨询'))
  await tick()
  try {
    assert.equal(f.calls.at(-1)?.text, '继续乙')
    assert.equal(f.main.length, 1)
    await f.request({ op: 'unlink', id: a.id, platform: 'feishu' })
    await f.request(f.enable(a.id))
  } finally {
    release()
    await Promise.all([blocked, queued, other, direct])
  }
  assert.equal(f.calls.length, 3)
  assert.equal(f.main.length, 1)
})
