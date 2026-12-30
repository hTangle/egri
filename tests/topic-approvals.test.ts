import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { hash } from '../server/store.ts'
import { Turn } from '../server/runtime/turn.ts'
import { ApprovalJournal } from '../server/runtime/approval-audit.ts'
import { topicFixture } from './topic-fixture.ts'
import type { Execute } from '../server/runtime/execute.ts'

async function setup(t: TestContext, run?: Execute) {
  const f = await topicFixture(run)
  const start = async () => {
    const id = f.create()
    await f.request(f.enable(id))
    return id
  }
  t.after(async () => {
    for (const s of f.runtime.index().sessions)
      for (const a of f.runtime.approvals(s.id))
        f.runtime.request({ op: 'decide', id: s.id, request: a.id, allow: false })
    await tick()
    await f.close()
  })
  return { ...f, start }
}

test('飞书工具审批显示完整请求，SDK 回调校验账号、私聊、原卡和一次性请求，不能跨话题', async (t) => {
  const f = await setup(t)
  const a = await f.start(),
    b = await f.start()
  await f.send(a, '审批')
  await f.send(b, '审批')
  const [one, two] = f.cards
  assert.ok(one.thread && two.thread && one.root !== two.root)
  assert.equal(f.replies.length, 0)
  const card = JSON.parse(one.content)
  assert.equal(card.schema, '2.0')
  assert.doesNotMatch(one.content, /"corner_radius"\s*:/)
  assert.equal(card.body.elements[0].columns[0].elements[0].text.content, f.runtime.approvals(a)[0].args)
  assert.doesNotMatch(one.content, /!status/)
  const [yes, no] = card.body.elements[1].columns.map(
    (col: { elements: { behaviors: { value: unknown }[] }[] }) => col.elements[0].behaviors[0].value,
  )
  assert.deepEqual(yes, { egriApproval: f.runtime.approvals(a)[0].id, decision: 'allow' })
  for (const attempt of [
    f.click(one.id, yes, 'ou_other'),
    f.click(one.id, yes, 'ou_owner', 'other_chat'),
    f.click(two.id, yes),
    f.click(one.id, { ...yes, decision: true }),
    f.click(one.id, { ...yes, session: b }),
  ])
    assert.equal((await attempt).toast.type, 'warning')
  assert.deepEqual(f.decisions, [])
  const results = await Promise.all([f.click(one.id, yes), f.click(one.id, no)])
  assert.deepEqual(
    results.map((r) => r.toast.type),
    ['success', 'warning'],
  )
  assert.deepEqual(f.decisions, [true])
  assert.equal(f.runtime.approvals(b).length, 1)
  assert.equal(f.patches[0].id, one.id)
  assert.match(f.patches[0].content, /已允许一次/)
  assert.doesNotMatch(f.patches[0].content, /button|!approve/)
  const request = f.runtime.approvals(b)[0].id
  await f.request({ op: 'decide', id: b, request, allow: false })
  assert.equal((await f.click(two.id, { egriApproval: request, decision: 'allow' })).toast.type, 'warning')
  assert.match(f.patches[1].content, /已拒绝/)
  assert.deepEqual(f.decisions, [true, false])
  const audit = f.store.db.prepare('SELECT * FROM runtime_approval_audit WHERE session=?')
  const first = audit.get(a)!
  assert.equal(first.source, 'feishu-card')
  assert.equal(first.origin, 'web')
  assert.equal(first.result, 'allowed')
  assert.equal(first.reference, hash(one.id))
  assert.equal(first.actor, 'admin')
  assert.equal(first.turn, f.runtime.detail(a).messages.find((m) => m.role === 'user')?.id)
  assert.doesNotMatch(JSON.stringify(first), /note.txt|ou_owner/)
  const second = audit.get(b)!
  assert.equal(second.result, 'rejected')
  assert.equal(second.source, 'web')
  assert.equal(second.reference, null)
  const step = f.runtime.detail(b).messages.find((m) => m.step?.audit)?.step
  assert.equal(step?.audit?.request, request)
  assert.equal(step?.audit?.digest, second.digest)
  assert.deepEqual(f.main, [])
})

test('飞书 230099 拒绝布局时保留简版按钮，同话题回调和状态更新仍然有效', async (t) => {
  const f = await setup(t)
  const id = await f.start()
  const warn = t.mock.method(console, 'warn', () => {})
  f.flags.rejectCard = 'format'
  await f.send(id, '审批')
  assert.equal(f.cards.length, 1)
  assert.equal(f.replies.length, 0)
  const card = f.cards[0]
  assert.equal(card.root, f.roots[0].id)
  assert.ok(card.thread)
  assert.doesNotMatch(card.content, /column_set|collapsible_panel|corner_radius/)
  const [detail, allow, reject] = JSON.parse(card.content).body.elements
  assert.equal(detail.text.content, f.runtime.approvals(id)[0].args)
  assert.deepEqual([allow.text.content, reject.text.content], ['允许一次', '拒绝'])
  assert.equal((await f.click(card.id, reject.behaviors[0].value)).toast.type, 'success')
  assert.deepEqual(f.decisions, [false])
  assert.match(f.patches[0].content, /已拒绝/)
  assert.doesNotMatch(f.patches[0].content, /column_set|button/)
  const logs = JSON.stringify(warn.mock.calls.map((c) => c.arguments))
  assert.match(logs, /230099.*200621/)
  assert.doesNotMatch(logs, /private payload|note.txt/)
})

test('飞书回复超时可能已发出，不重复投递卡片或文字', async (t) => {
  const f = await setup(t)
  const id = await f.start()
  f.flags.rejectCard = 'timeout'
  await f.send(id, '审批')
  assert.equal(f.runtime.detail(id).session.topics?.feishu, 'failed')
  assert.equal(f.runtime.approvals(id).length, 1)
  assert.deepEqual([f.cards, f.replies, f.main], [[], [], []])
})

test('卡片明确被拒时在同话题直接显示详情和命令，卡片关闭同步后不可重用', async (t) => {
  const f = await setup(t)
  const id = await f.start()
  f.flags.rejectCard = true
  await f.send(id, '审批')
  const reply = f.replies[0]
  assert.match(reply.text, /Edit[\s\S]*note.txt[\s\S]*!approve [\s\S]*!reject /)
  assert.equal(reply.root, f.roots[0].id)
  await f.receive(reply.root, '!reject ' + f.runtime.approvals(id)[0].id)
  assert.equal(
    f.store.db.prepare('SELECT source FROM runtime_approval_audit WHERE session=?').get(id)?.source,
    'feishu-command',
  )
  f.flags.rejectCard = false
  await f.send(id, '审批')
  const { id: card } = f.cards[0]
  const request = f.runtime.approvals(id)[0].id
  await f.request({ op: 'unlink', id, platform: 'feishu' })
  await f.request(f.enable(id))
  assert.equal((await f.click(card, { egriApproval: request, decision: 'allow' })).toast.type, 'warning')
  assert.equal(f.runtime.approvals(id).length, 1)
  assert.deepEqual(f.main, [])
})

test('敏感路径和超长参数不外发，不允许伪造许可或用文字命令绕过，仍可拒绝', async (t) => {
  const decisions: boolean[] = []
  const f = await setup(t, async (_, p, out) => {
    out.native(p.nativeId || 'limited')
    await new Promise<void>((resolve) =>
      out.ask('key', 'Bash', { command: p.text === '长' ? 'x'.repeat(1850) : 'cat .env' }, (allow) => {
        decisions.push(allow)
        resolve()
      }),
    )
    return undefined
  })
  const id = await f.start()
  for (const input of ['敏感', '长']) {
    await f.send(id, input)
    const card = f.cards.at(-1)!
    const request = f.runtime.approvals(id)[0].id
    assert.doesNotMatch(card.content, /允许一次|!approve|\.env|xxx/)
    await f.receive(card.root, '!status')
    await f.receive(card.root, '!approve ' + request)
    assert.doesNotMatch(JSON.stringify(f.replies), /\.env|xxx/)
    assert.equal(
      (await f.click(card.id, { egriApproval: request, decision: 'allow' })).toast.type,
      'warning',
    )
    assert.equal(
      (await f.click(card.id, { egriApproval: request, decision: 'reject' })).toast.type,
      'success',
    )
    await tick()
  }
  assert.deepEqual(decisions, [false, false])
})

test('审批超时或网页先做决定时，迟到的卡片会被更新成只读状态', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 })
  const f = await setup(t)
  const id = await f.start()
  await f.send(id, '审批')
  const request = f.runtime.approvals(id)[0].id
  t.mock.timers.tick(120001)
  await tick()
  assert.equal(
    (await f.click(f.cards[0].id, { egriApproval: request, decision: 'allow' })).toast.type,
    'warning',
  )
  assert.match(f.patches[0].content, /审批超时/)
  assert.equal(
    f.store.db.prepare('SELECT source FROM runtime_approval_audit WHERE request=?').get(request)?.source,
    'timeout',
  )
  let release!: () => void
  f.flags.holdCard = new Promise((resolve) => {
    release = resolve
  })
  await f.send(id, '审批')
  await f.request({ op: 'decide', id, request: f.runtime.approvals(id)[0].id, allow: false })
  release()
  await tick()
  assert.match(f.patches[1].content, /已拒绝/)
  assert.deepEqual(f.decisions, [false, false])
})

test('网页与飞书同时决定，拒绝先到时只记录一次，客户端无法伪造来源', async (t) => {
  const f = await setup(t)
  const id = await f.start()
  await f.send(id, '审批')
  const request = f.runtime.approvals(id)[0].id
  const web = { op: 'decide', id, request, allow: true }
  assert.equal((await f.request({ ...web, source: 'feishu-card' })).statusCode, 400)
  const [clicked, late] = await Promise.all([
    f.click(f.cards[0].id, { egriApproval: request, decision: 'reject' }),
    f.request(web),
  ])
  assert.equal(clicked.toast.type, 'success')
  assert.equal(late.statusCode, 409)
  assert.deepEqual(f.decisions, [false])
  const rows = f.store.db.prepare('select * from runtime_approval_audit where session=?').all(id)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].source, 'feishu-card')
  assert.equal(rows[0].result, 'rejected')
})

test('启动只关闭未决记录，不复用旧授权，不覆盖已有结果', async (t) => {
  const f = await setup(t)
  const db = f.store.db
  const pending = new ApprovalJournal(db).forTurn('s', 't', 'feishu')
  for (const id of ['old', 'finished']) pending.open({ id, args: '{}', interactive: false, tool: 'Edit' })
  pending.settle('finished', { source: 'web' }, 'rejected')
  new ApprovalJournal(db)
  assert.throws(() => pending.settle('old', { source: 'web' }, 'allowed'))
  const read = db.prepare('SELECT * from runtime_approval_audit where request=?')
  assert.equal(read.get('finished')?.result, 'rejected')
  assert.equal(read.get('old')?.result, 'closed')
  assert.equal(read.get('old')?.source, 'restart')
})

test('审批审计写入失败时中断，未把允许决定传给 CLI', async (t) => {
  const f = await setup(t)
  const journal = new ApprovalJournal(f.store.db).forTurn('s', 't', 'web')
  const run = new Turn({ journal, native() {}, event() {}, save() {} })
  const decisions: boolean[] = []
  run.output.ask('call', 'Write', { path: 'safe' }, (allow) => decisions.push(allow))
  const request = run.approvals[0].id
  f.store.db.exec(
    "CREATE TEMP TRIGGER fail_audit BEFORE UPDATE ON runtime_approval_audit BEGIN SELECT RAISE(ABORT,'test'); END",
  )
  assert.throws(() => run.decide(request, true), /无法记录审批/)
  assert.ok(run.stopped)
  assert.deepEqual(decisions, [])
  assert.throws(() => run.decide(request, true), /审批已失效/)
})

test('定时器因事件循环延迟尚未触发时，超时点击也必须拒绝', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 2000 })
  const f = await setup(t)
  const journal = new ApprovalJournal(f.store.db).forTurn('s', 't', 'feishu')
  const run = new Turn({ journal, native() {}, event() {}, save() {} })
  const decisions: boolean[] = []
  run.output.ask('call', 'Edit', { file: 'probe' }, (v) => decisions.push(v))
  const request = run.approvals[0].id
  t.mock.timers.setTime(122001)
  assert.throws(() => run.decide(request, true), /超时/)
  assert.deepEqual(decisions, [false])
  const row = f.store.db.prepare('SELECT * FROM runtime_approval_audit WHERE request=?').get(request)!
  assert.equal(row.source, 'timeout')
  assert.equal(row.result, 'expired')
  assert.equal(row.actor, null)
  assert.equal(row.origin, 'feishu')
  run.close()
})
