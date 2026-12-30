import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { topicFixture } from './topic-fixture.ts'

async function setup(t: TestContext) {
  const f = await topicFixture()
  const mode = (id: string, value: string) =>
    f.runtime.request({
      op: 'change',
      id,
      field: 'permission',
      value,
      ...(value === 'full-access' ? { confirmFullAccess: true } : {}),
    })
  const start = async (title: string) => {
    const id = f.create()
    await f.request(f.enable(id))
    await f.send(id, title)
    mode(id, 'full-access')
    return { id, root: f.roots.at(-1)!.id }
  }
  const access = (id: string, full: boolean) => ({
    op: 'feishuAccess',
    id,
    full,
    revision: f.runtime.detail(id).session.feishuAccess!.revision,
    ...(full ? { confirmFullAccess: true } : {}),
  })
  const send = async (root: string, text: string) => f.receive(root, text)
  t.after(async () => {
    for (const s of f.runtime.index().sessions)
      for (const a of f.runtime.approvals(s.id))
        f.runtime.request({ op: 'decide', id: s.id, request: a.id, allow: false })
    await tick()
    await f.close()
  })
  return { ...f, mode, start, access, sendInTopic: send }
}

test('本人话题 Full Access 需网页按会话单独确认，禁止旧页面、飞书指令、旧消息和其他话题借用', async (t) => {
  const f = await setup(t)
  const a = await f.start('甲'),
    b = await f.start('乙')
  const grant = f.access(a.id, true)
  assert.notEqual((await f.request({ ...grant, confirmFullAccess: undefined })).statusCode, 200)
  assert.notEqual((await f.request({ ...grant, id: b.id })).statusCode, 200)
  assert.throws(() => f.runtime.request(grant, () => {}, 'feishu'), /工作台/)
  await f.sendInTopic(a.root, '网页已授权但飞书未确认')
  assert.equal(f.calls.at(-1)?.permission, 'default')
  await f.receive(a.root, '!status')
  assert.match(f.replies.at(-1)!.text, /当前入口权限 · 默认审批[\s\S]*单独授权/)
  await f.sendInTopic(a.root, '审批')
  assert.match(f.cards.at(-1)!.content, /本轮从飞书发起，使用默认审批/)
  const approval = f.runtime.approvals(a.id)[0]
  assert.match(approval.hint!, /同步会话/)
  assert.equal(approval.scope?.entry, 'topic')
  assert.equal(approval.scope?.configured, 'full-access')
  assert.equal(approval.scope?.requested, 'default')
  assert.match(f.cards.at(-1)!.content, /飞书话题.*Full Access.*本轮下发/)
  await f.receive(a.root, '!reject ' + approval.id)
  assert.equal((await f.request(grant)).statusCode, 200)
  assert.equal((await f.request(grant)).statusCode, 409)
  const n = f.calls.length
  await f.receive(a.root, '没有时间戳', { created: undefined })
  await f.receive(a.root, '旧事件', { created: 1 })
  await f.receive(a.root, '其他人', { sender: 'other', created: Date.now() + 1 })
  await f.receive(a.root, '!status')
  assert.match(f.replies.at(-1)!.text, /当前入口权限 · Full Access/)
  assert.equal(f.calls.length, n)
  await f.sendInTopic(a.root, '甲确认后')
  await f.sendInTopic(b.root, '乙未确认')
  assert.deepEqual(
    f.calls.slice(-2).map((x) => x.permission),
    ['full-access', 'default'],
  )
  assert.equal((await f.request({ ...f.enable(a.id), platform: 'unknown' })).statusCode, 400)
  f.mode(a.id, 'plan')
  await f.sendInTopic(a.root, '切回计划')
  assert.equal(f.calls.at(-1)?.permission, 'plan')
  assert.equal((await f.request(f.access(a.id, true))).statusCode, 403)
  f.mode(a.id, 'full-access')
  await f.sendInTopic(a.root, '重新提权需再次确认')
  assert.equal(f.calls.at(-1)?.permission, 'default')
  assert.equal((await f.request(f.access(a.id, true))).statusCode, 200)
  await f.request({ op: 'unlink', id: a.id, platform: 'feishu' })
  await f.request(f.enable(a.id))
  await f.sendInTopic(a.root, '重开')
  assert.equal(f.calls.at(-1)?.permission, 'default')
})

test('队列使用本会话已确认权限，撤销即时限制后续轮次，运行中不允许提权', async (t) => {
  const f = await setup(t)
  const { id, root } = await f.start('测试')
  assert.equal((await f.request(f.access(id, true))).statusCode, 200)
  for (const revoke of [false, true]) {
    await f.sendInTopic(root, '审批')
    await f.sendInTopic(root, '待执行')
    assert.equal(f.runtime.detail(id).queue!.items[0].source, 'feishu')
    if (revoke) {
      assert.equal((await f.request(f.access(id, false))).statusCode, 200)
      assert.equal((await f.request(f.access(id, true))).statusCode, 409)
    }
    await f.receive(root, '!approve ' + f.runtime.approvals(id)[0].id)
    await tick()
    assert.equal(f.calls.at(-1)?.text, '待执行')
    assert.equal(f.calls.at(-1)?.permission, revoke ? 'default' : 'full-access')
    assert.equal(f.runtime.detail(id).session.permission, 'full-access')
  }
})

test('本人确认保存在原话题，重启可用，换应用清除授权', async (t) => {
  const f = await setup(t)
  const { id, root } = await f.start('测试')
  await f.request(f.access(id, true))
  await f.app.close()
  const next = await f.boot()
  try {
    assert.equal(next.runtime.detail(id).session.feishuAccess!.full, true)
    await next.receive(root, '重启后', { created: Date.now() + 1 })
    assert.equal(f.calls.at(-1)?.permission, 'full-access')
    next.hub.changePlatform('feishu', undefined, true)
    assert.equal(next.runtime.detail(id).session.feishuAccess, undefined)
  } finally {
    await next.app.close()
  }
})
