import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { FeishuOutbox } from '../server/feishu-outbox.ts'
import { Store, secret } from '../server/store.ts'
import { topicFixture } from './topic-fixture.ts'

test('本人话题断线时保留增量，重启按顺序发回同一话题，不重跑 CLI', async (t) => {
  const f = await topicFixture()
  t.after(() => f.close())
  const id = f.create()
  await f.send(id, '不要补历史')
  await f.request(f.enable(id))
  await f.send(id, '起点')
  const root = f.roots[0].id
  f.status('connecting')
  await f.send(id, '离线第一条')
  await f.send(id, '离线第二条')
  assert.equal(f.runtime.detail(id).session.topics?.feishu, 'retrying')
  assert.equal(f.store.outbox.all().length, 4)
  assert.equal(f.replies.length, 1)
  await f.app.close()
  const next = await f.boot()
  try {
    await tick()
    assert.equal(f.store.outbox.all().length, 0)
    assert.equal(next.runtime.detail(id).session.topics?.feishu, 'ready')
    assert.equal(f.roots.length, 1)
    assert.equal(f.calls.length, 4)
    assert.ok(f.replies.every((r) => r.root === root))
    assert.deepEqual(
      f.replies.map((r) => r.text),
      ['答复 起点', '离线第一条', '答复 离线第一条', '离线第二条', '答复 离线第二条'],
    )
    assert.equal(f.main.length, 0)
    assert.equal(new Set(f.attempts).size, 5)
  } finally {
    await next.app.close()
  }
})

test('超时重试复用飞书 UUID，根消息已带提问时不额外发送标题', async (t) => {
  const f = await topicFixture()
  t.after(() => f.close())
  const id = f.create()
  await f.request(f.enable(id))
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  f.flags.timeoutAt = 1
  await f.send(id, '短问题')
  assert.equal(f.runtime.detail(id).session.topics?.feishu, 'retrying')
  assert.equal(f.attempts.length, 1)
  t.mock.timers.tick(1000)
  await tick()
  assert.ok(f.attempts[0])
  assert.equal(f.attempts[1], f.attempts[0])
  assert.equal(f.roots.length, 1)
  assert.deepEqual(
    f.replies.map((r) => r.text),
    ['答复 短问题'],
  )
  assert.equal(f.runtime.detail(id).session.topics?.feishu, 'ready')
  assert.equal(f.store.outbox.all().length, 0)
})
test('撤销再开启后清除积压消息，不恢复旧投递权限', async (t) => {
  const f = await topicFixture()
  t.after(() => f.close())
  const id = f.create()
  await f.request(f.enable(id))
  f.status('connecting')
  await f.send(id, '已撤销')
  await f.request({ op: 'unlink', id, platform: 'feishu' })
  f.status('online')
  await f.request(f.enable(id))
  await tick()
  assert.equal(f.store.outbox.all().length, 0)
  assert.equal(f.roots.length, 0)
  await f.send(id, '新消息')
  assert.deepEqual(
    f.replies.map((r) => r.text),
    ['答复 新消息'],
  )
})
test('故障退避有界、过期与应用变化停止发送，权限拒绝不重试', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 })
  const store = new Store(':memory:', secret())
  t.after(() => store.db.close())
  let scope = 'original'
  const queue = new FeishuOutbox(
    store,
    () => scope,
    () => true,
  )
  const make = () =>
    queue.enqueue({
      kind: 'topic',
      session: 'test',
      topic: 'topic',
      activation: 'a',
      role: 'agent',
      text: 'answer',
    })!
  let tries = 0
  const run = (code: number) =>
    queue.run(
      make(),
      () => true,
      async () => {
        tries++
        throw { response: { status: code } }
      },
      () => {},
    )
  assert.equal(await run(403), 'failed')
  assert.equal(tries, 1)
  const change = run(503)
  await tick()
  scope = 'other'
  queue.wake()
  assert.equal(await change, 'skipped')
  assert.equal(tries, 2)
  const expired = run(429)
  await tick()
  t.mock.timers.tick(600000)
  assert.equal(await expired, 'unknown')
  assert.equal(tries, 3)
  const limited = run(503)
  for (let i = 0; i < 5; i++) {
    await tick()
    t.mock.timers.tick(60000)
  }
  assert.equal(await limited, 'unknown')
  assert.equal(tries, 9)
})

test('连接限流按同一消息重试，不重复已送达的首段，也不跳过后续正文', async (t) => {
  const f = await topicFixture()
  t.after(() => f.close())
  const id = f.create()
  await f.request(f.enable(id))
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  f.flags.throttleAt = 2
  await f.send(id, '正文'.repeat(4500))
  assert.equal(f.attempts.length, 2)
  assert.equal(f.replies.length, 1)
  assert.equal(f.store.outbox.all()[0].part, 1)
  t.mock.timers.tick(1000)
  await tick()
  assert.equal(f.attempts[1], f.attempts[2])
  assert.notEqual(f.attempts[0], f.attempts[1])
  assert.equal(f.replies.length, f.attempts.length - 1)
  assert.equal(f.store.outbox.all().length, 0)
})
