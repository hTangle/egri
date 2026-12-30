import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { TopicCards } from '../server/runtime/topic-cards.ts'
import { queueLimit } from '../shared.ts'
import { topicFixture } from './topic-fixture.ts'
import { privateHistory } from '../server/feishu-inbox.ts'

async function until(done: () => boolean) {
  for (let i = 0; i < 150; i++) {
    if (done()) return
    await wait(10)
  }
  assert.fail('等待话题处理超时')
}
async function setup(t: TestContext, agent: 'claude' | 'opencode' | 'codex' = 'claude') {
  const f = await topicFixture(undefined, agent)
  const id = f.create()
  await f.request(f.enable(id))
  await f.send(id, '起点')
  const root = f.roots[0].id
  const queued = () => f.store.db.prepare('select count(*) n from runtime_topic_inbox').get()!.n
  t.after(async () => {
    for (const a of f.runtime.approvals(id))
      await f.request({ op: 'decide', id, request: a.id, allow: false })
    await f.close()
  })
  return { ...f, id, root, queued }
}

test('完全离线期间的开发要求补收一次，同一条随后经长连接再投不会运行第二次', async (t) => {
  const f = await setup(t)
  f.status('connecting')
  const e = f.event(f.root, '收到后执行一次')
  f.history.push(e, e, f.event(f.root, '!stop'))
  await wait(10)
  f.status('online')
  await until(() => f.calls.length === 2)
  f.inbound(e)
  f.status('connecting')
  await wait(10)
  f.status('online')
  await wait(35)
  assert.deepEqual(
    f.calls.map((c) => c.text),
    ['起点', e.text],
  )
  assert.equal(f.queued(), 0)
  assert.equal(f.main.length, 0)
  assert.equal(f.replies.filter((r) => r.text.includes('收到后执行一次')).length, 1)
})

test('收到话题后立即停止，重启先恢复未开始的任务，已执行的任务再次重启不重放', async (t) => {
  const f = await setup(t)
  const e = f.event(f.root, '一次性任务')
  f.inbound(e)
  f.status('connecting')
  assert.equal(f.queued(), 1)
  await f.app.close()
  const next = await f.boot()
  await until(() => f.calls.length === 2)
  assert.equal(f.queued(), 0)
  f.inbound(e)
  await next.app.close()
  f.history.push(e)
  const last = await f.boot()
  try {
    await wait(50)
    assert.equal(f.calls.length, 2)
    assert.equal(last.runtime.detail(f.id).messages.filter((m) => m.source === 'feishu').length, 1)
  } finally {
    await last.app.close()
  }
})

test('审批等待期间断网恢复只发一张有效卡，入队任务和审批均拒绝重复消费', async (t) => {
  const f = await setup(t)
  f.status('connecting')
  await f.send(f.id, '审批')
  assert.equal(f.cards.length, 0)
  const req = f.runtime.approvals(f.id)[0]
  const msg = f.event(f.root, '后续')
  f.history.push(msg, f.event(f.root, '!approve ' + req.id))
  await wait(10)
  f.status('online')
  await until(() => f.cards.length === 1 && !!f.runtime.detail(f.id).queue?.items.length)
  f.inbound(msg)
  f.status('connecting')
  f.status('online')
  await wait(30)
  assert.equal(f.cards.length, 1)
  assert.equal(f.runtime.detail(f.id).queue?.items.length, 1)
  assert.deepEqual(f.decisions, [])
  const click = () => f.click(f.cards[0].id, { egriApproval: req.id, decision: 'allow' })
  assert.equal((await click()).toast.type, 'success')
  assert.equal((await click()).toast.type, 'warning')
  await until(() => f.calls.length === 3)
  assert.deepEqual(f.decisions, [true])
  assert.equal(f.queued(), 0)
  assert.equal(f.main.length, 0)
})

test('已解绑再开同一话题，不补收停用前后遗留任务', async (t) => {
  const f = await setup(t)
  f.inbound(f.event(f.root, '旧授权'))
  f.status('connecting')
  await f.request({ op: 'unlink', id: f.id, platform: 'feishu' })
  f.history.push(f.event(f.root, '未启用'))
  await wait(10)
  f.status('online')
  await f.request(f.enable(f.id))
  await wait(30)
  assert.equal(f.queued(), 0)
  assert.equal(f.calls.length, 1)
})

test('飞书开发话题补查只读取本人当前线程、根、私聊和时间范围，拒绝审批指令', async () => {
  const sender = { sender_type: 'user', id_type: 'open_id', id: 'owner' }
  const good = {
    chat_type: 'p2p',
    chat_id: 'chat',
    thread_id: 'thread',
    root_id: 'root',
    sender,
    msg_type: 'post',
    create_time: '1010',
    body: { content: '{"content":[[{"tag":"text","text":"工作"}]]}' },
  }
  const others = [
    { chat_type: 'group' },
    { sender: { ...sender, id: 'someone' } },
    { thread_id: 'other' },
    { root_id: 'other' },
    { chat_id: 'other' },
    { updated: true },
    { deleted: true },
    { create_time: '990' },
    { msg_type: 'text', body: { content: '{"text":" !approve id"}' } },
  ]
  const reader = privateHistory(
    {
      async list(req) {
        assert.equal(req!.params.container_id_type, 'thread')
        assert.equal(req!.params.container_id, 'thread')
        assert.equal(req!.params.start_time, undefined)
        return {
          code: 0,
          data: {
            items: [
              { ...good, message_id: 'ok' },
              ...others.map((m, i) => ({ ...good, ...m, message_id: 'bad' + i })),
            ],
          },
        }
      },
    },
    new AbortController().signal,
  )
  const rows = await reader(
    { sender: 'owner', chat: 'chat', topic: { root: 'root', threadId: 'thread' } },
    1000,
    2000,
  )
  assert.deepEqual(
    rows.map((e) => [e.id, e.root, e.threadId, e.text]),
    [['ok', 'root', 'thread', '工作']],
  )
})

test('服务重启后把旧审批卡和问题卡改为只读，迟到的按钮无权启动任务', async (t) => {
  const f = await setup(t)
  const previous = new TopicCards(f.hub)
  const request = crypto.randomUUID()
  previous.watch(request).tracked!('old')
  const question = crypto.randomUUID()
  previous.watch(question, true).tracked!('old-question')
  await f.app.close()
  const next = await f.boot()
  try {
    await until(() => f.patches.length === 2)
    assert.match(f.patches.find((p) => p.id === 'old')!.content, /审批已失效/)
    assert.match(f.patches.find((p) => p.id === 'old-question')!.content, /提问已失效/)
    assert.doesNotMatch(JSON.stringify(f.patches), /button|!approve|!answer/)
    assert.equal(
      (await f.click('old-question', { egriQuestion: question, choice: 0 })).toast.type,
      'warning',
    )
    const result = await f.click('old', { egriApproval: request, decision: 'allow' })
    assert.equal(result.toast.type, 'warning')
    assert.equal(f.decisions.length, 0)
    assert.equal(f.calls.length, 1)
    assert.equal(f.store.db.prepare('select count(*) n from runtime_topic_cards').get()!.n, 0)
  } finally {
    await next.app.close()
  }
})

test('开发队列已满时只回复一次，不能等队列空了悄悄补跑', async (t) => {
  const f = await setup(t)
  await f.send(f.id, '审批')
  for (let i = 0; i < queueLimit; i++) f.inbound(f.event(f.root, '占位' + i))
  const overflow = f.event(f.root, '超限请求')
  f.inbound(overflow)
  await until(() => f.queued() === 0)
  f.inbound(overflow)
  await wait(30)
  assert.equal(f.runtime.detail(f.id).queue?.items.length, queueLimit)
  assert.equal(f.replies.filter((r) => r.text.includes('队列已满')).length, 1)
  assert.equal(f.queued(), 0)
})

test('运行记录写入失败回滚时不丢任务，重连后仅提交一次', async (t) => {
  const f = await setup(t)
  f.store.db.exec(
    "CREATE TRIGGER fail_turn BEFORE INSERT ON runtime_messages BEGIN SELECT RAISE(ABORT,'disk'); END",
  )
  const input = f.event(f.root, '等恢复')
  f.inbound(input)
  await wait(60)
  assert.equal(f.calls.length, 1)
  assert.equal(f.queued(), 1)
  f.status('connecting')
  f.store.db.exec('DROP TRIGGER fail_turn')
  f.status('online')
  await until(() => f.calls.length === 2)
  f.inbound(input)
  await wait(15)
  assert.equal(f.queued(), 0)
  assert.equal(f.calls.length, 2)
  assert.equal(f.runtime.detail(f.id).messages.filter((m) => m.source === 'feishu').length, 1)
})

test('话题离线图片先交给本人确认，撤销话题后旧确认不能执行', async (t) => {
  const f = await setup(t)
  f.status('connecting')
  const e = f.event(f.root, '图片核对', { imageKeys: ['test-image'] })
  f.history.push(e)
  await wait(10)
  f.status('online')
  await until(() => f.queued() === 1)
  const cookies = { egri_native: f.store.ticket('admin') }
  const url = '/api/recovery'
  const r = await f.app.inject({ url, cookies })
  const row = r.json().entries[0]
  assert.equal(row.images, 1)
  assert.equal(row.session, f.id)
  f.inbound(e)
  await wait(30)
  assert.equal(f.calls.length, 1)
  await f.request({ op: 'unlink', id: f.id, platform: 'feishu' })
  const response = await f.app.inject({
    url,
    cookies,
    method: 'POST',
    payload: { key: row.key, allow: true },
  })
  assert.equal(response.statusCode, 409)
  assert.equal(f.calls.length, 1)
  assert.equal(f.queued(), 0)
})

for (const agent of ['claude', 'codex', 'opencode'] as const) {
  test(agent + ' · 补收和实时重投同一消息，网页和卡片并发只处理一次审批', async (t) => {
    const f = await setup(t, agent)
    f.status('connecting')
    const e = f.event(f.root, '审批')
    f.history.push(e, e)
    await wait(10)
    f.status('online')
    f.inbound(e)
    await until(() => f.cards.length === 1)
    const request = f.runtime.approvals(f.id)[0].id
    const [web, card] = await Promise.all([
      f.request({ op: 'decide', id: f.id, request, allow: false }),
      f.click(f.cards[0].id, { egriApproval: request, decision: 'allow' }),
    ])
    assert.equal(Number(web.statusCode === 200) + Number(card.toast.type === 'success'), 1)
    await until(() => !f.runtime.detail(f.id).session.thinking)
    assert.equal(f.decisions.length, 1)
    assert.equal(f.calls.length, 2)
    assert.equal(f.store.ledger.report('dev', '飞书话题').today.n, 1)
    assert.equal(
      f.store.db
        .prepare("SELECT count(*) n FROM runtime_approval_audit WHERE result IN ('allowed','rejected')")
        .get()!.n,
      1,
    )
  })
}
