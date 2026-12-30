import './fixtures/test-plugins.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, realpathSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { Store, secret } from '../server/store.ts'
import { FeishuOutbox } from '../server/feishu-outbox.ts'
import { matchesFinalCard } from '../server/feishu-quotes.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { ApprovalJournal } from '../server/runtime/approval-audit.ts'
import { Turn } from '../server/runtime/turn.ts'
import { reviewLocations } from '../server/runtime/review-evidence.ts'
import { reviewGateway, reviewMeter } from '../server/runtime/review-metrics.ts'
import type { RemoteMessage } from '../shared.ts'

test('Full Access 子任务只记来源、真实模式和关联摘要，保留未知审批原因', (t) => {
  const store = new Store(':memory:', secret())
  t.after(() => store.db.close())
  const saved: RemoteMessage[] = []
  const turn = new Turn({
    native() {},
    event() {},
    save: (m) => saved.push(m),
    approvalScope: {
      agent: 'claude',
      entry: 'web',
      configured: 'full-access',
      granted: 'full-access',
      requested: 'full-access',
    },
    journal: new ApprovalJournal(store.db).forTurn('s', 't', 'web'),
  })
  t.after(() => turn.close())
  turn.output.permissionMode?.('full-access')
  turn.output.ask('key', 'Bash', { command: 'pwd' }, () => {}, 'tool-actual-id', {
    child: true,
    parent: 'top-secret-id',
  })
  const req = turn.approvals[0]
  assert.match(req.hint!, /网页.*子任务.*Full Access.*CLI 未提供审批原因/)
  turn.decide(req.id, true)
  assert.equal(saved.at(-1)?.step?.audit?.scope?.parent?.length, 12)
  const row = store.db.prepare('select * from runtime_approval_audit').get()!
  assert.doesNotMatch(JSON.stringify(row), /pwd|tool-actual-id|top-secret-id/)
  assert.deepEqual(JSON.parse(String(row.context)), saved.at(-1)?.step?.audit?.scope)
  assert.equal(row.result, 'allowed')
  assert.throws(() => turn.decide(req.id, true))
})

test('只定位允许的 Git 源端区块，支持八进制路径，忽略删除和伪造文件头', () => {
  const patch = [
    'diff --git a/a b/a',
    '--- a/a',
    '+++ "b/\\344\\270\\255.js"',
    '@@ -1,2 +5,2 @@',
    '+++ b/fake',
    '@@ -9 +12 @@ fn',
    'diff --git a/a b/a',
    '--- a/a',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    'diff --git a/s b/s',
    '+++ b/other',
    '@@ -0,0 +1 @@',
  ].join('\n')
  assert.deepEqual(reviewLocations(patch, new Set(['中.js', 'fake'])), [
    ['中.js', 5, 2],
    ['中.js', 12, 1],
  ])
})

test('评审统计仅核对本轮网关，缓存和推理不重复累计，工具增量不重复计数', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'egri-meter-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'usage')
  const id = 'a'.repeat(36)
  const ok = {
    t: new Date(4000).toISOString(),
    agent: 'claude',
    native_session: id,
    status: 200,
    ms: 321,
    in: 6,
    out: 21,
    cache_read: 22,
    cache_write: 3,
    reasoning: 17,
  }
  writeFileSync(
    file,
    [
      ok,
      { ...ok, native_session: id + 'a' },
      { ...ok, t: new Date(0).toISOString() },
      { ...ok, agent: 'other' },
    ]
      .map((x) => JSON.stringify(x))
      .join('\n'),
  )
  assert.deepEqual(reviewGateway(file, id, 3000, 6000), {
    requests: 1,
    ms: 321,
    errors: 0,
    tokens: 52,
    cached: 22,
    reasoning: 17,
  })
  symlinkSync(file, file + '-link')
  assert.equal(reviewGateway(file + '-link', id, 3000, 6000), undefined)
  const turn = new Turn({ native: () => assert.fail(), event() {}, save() {} })
  const meter = reviewMeter(turn.output)
  meter.output.native(id)
  for (const [key, path] of [
    ['a', 'p1'],
    ['b', 'p2'],
    ['c', 'p1'],
  ]) {
    meter.output.step(key, { status: 'running', name: 'Read', input: {} })
    meter.output.step(key, { name: 'Read', input: { path }, status: 'completed', durationMs: 15 })
  }
  meter.finish()
  turn.close()
  assert.equal(turn.reviewMetrics?.toolMs, 45)
  assert.equal(turn.reviewMetrics?.repeated, 1)
  assert.equal(turn.reviewMetrics?.tools, 3)
  assert.doesNotMatch(JSON.stringify(turn.reviewMetrics), /p1|p2/)
})

test('服务中断只恢复同轮证据，保留未决审批、提问、文件范围和压缩状态，不重跑', async (t) => {
  const store = new Store(':memory:', secret())
  const directory = realpathSync(tmpdir())
  let runs = 0
  const start = () =>
    new Runtime(store, {
      roots: [directory],
      files: { claude: 'test' },
      run: async () => {
        runs++
        return undefined
      },
    })
  const old = start()
  const { id } = old.request({ op: 'spawn', id: 'local', agent: 'claude', directory }) as { id: string }
  await old.shutdown()
  const db = store.db
  const s = JSON.parse(String(db.prepare('SELECT json FROM runtime_sessions WHERE id=?').get(id)?.json))
  s.thinking = true
  s.compaction = { state: 'running', model: 'test', elapsedMs: 300, retries: 1 }
  s.checkpoint = { turn: 'current', snapshot: true, questions: 1, approvals: 1 }
  db.prepare('UPDATE runtime_sessions SET json=? WHERE id=?').run(JSON.stringify(s), id)
  for (const [key, name, status] of [
    ['old', 'Old', 'completed'],
    ['current', '', ''],
    ['a', 'Edit', 'completed'],
    ['b', 'Bash', 'running'],
  ]) {
    const m = {
      id: key,
      time: 1,
      role: name ? 'tool' : 'user',
      text: key,
      step: name ? { name, status } : undefined,
    }
    db.prepare('INSERT INTO runtime_messages(session,json) VALUES(?,?)').run(id, JSON.stringify(m))
  }
  const runtime = start()
  t.after(async () => {
    await runtime.shutdown()
    db.close()
  })
  const d = runtime.detail(id)
  assert.equal(d.outcome?.last, 'Edit')
  assert.equal(d.outcome?.completed, 1)
  assert.equal(d.outcome?.uncertain, 1)
  assert.equal(d.outcome?.approvals, 1)
  assert.equal(d.outcome?.questions, 1)
  assert.equal(d.approvals.length, 0)
  assert.match(d.session.snapshotNote!, /不完整/)
  assert.equal(d.compaction?.state, 'interrupted')
  assert.equal(runs, 0)
})

test('飞书 HTTP 成功后长连接离线仍记回执，断点不倒退，旧范围失效', async (t) => {
  const store = new Store(':memory:', secret())
  let online = true
  const outbox = new FeishuOutbox(
    store,
    () => 'same',
    () => online,
  )
  t.after(() => {
    outbox.close()
    store.db.close()
  })
  const job = outbox.enqueue({
    kind: 'topic',
    session: 'test',
    activation: 'a',
    role: 'agent',
    topic: 't',
    text: 'answer',
  })!
  const result = await outbox.run(
    job,
    () => true,
    async (cursor) => {
      cursor.uuid(0)
      online = false
      cursor.confirm(0)
      assert.throws(() => cursor.confirm(0))
    },
    () => {},
  )
  assert.equal(result, 'sent')
  assert.equal(outbox.pending()[0].part, 1)
  online = true
  outbox.save({ ...job, attemptedPart: 1 })
  assert.equal(
    await outbox.run(
      outbox.pending()[0],
      () => true,
      async () => {
        throw Error('拒绝')
      },
      () => {},
    ),
    'unknown',
  )
  assert.equal(
    await outbox.run(
      job,
      () => false,
      async () => assert.fail(),
      () => {},
    ),
    'skipped',
  )
})

test('原流式卡片只接受已完成、时间及完整正文完全相符的回读', () => {
  const c = {
    schema: '2.0',
    header: { title: { content: '已完成 · 5 秒' } },
    config: { streaming_mode: false },
    body: { elements: [{ tag: 'markdown', element_id: 'stream_body', content: '实际正文' }] },
  }
  assert.ok(matchesFinalCard(JSON.stringify(c), '实际正文', 5, true))
  assert.ok(!matchesFinalCard(JSON.stringify(c), '实际', 5, true))
  assert.ok(!matchesFinalCard(JSON.stringify(c), '实际正文', 4, true))
  c.config.streaming_mode = true
  assert.ok(!matchesFinalCard(JSON.stringify(c), '实际正文', 5, true))
})

test('右栏 MR 跨页取回、按仓库编号去重、排除工具及外域、与会话隔离', async (t) => {
  const store = new Store(':memory:', secret())
  const directory = realpathSync(tmpdir())
  const r = new Runtime(store, { roots: [directory], files: { claude: 'fixture' } })
  t.after(async () => {
    await r.shutdown()
    store.db.close()
  })
  const { id } = r.request({ op: 'spawn', agent: 'claude', directory, id: 'local' }) as { id: string }
  const write = store.db.prepare('insert into runtime_messages(session,json) values(?,?)')
  const mr = 'https://git.example.invalid/a/b/merge_requests/'
  write.run(id, JSON.stringify({ role: 'user', text: mr + '10/changes?q=x' }))
  for (let i = 0; i < 220; i++) write.run(id, JSON.stringify({ role: 'tool', text: mr + '99' }))
  write.run('other', JSON.stringify({ role: 'user', text: mr + '13' }))
  assert.deepEqual(r.detail(id, true).mergeRequests, [{ repo: 'a/b', number: 10, url: mr + '10' }])
  write.run(
    id,
    JSON.stringify({
      role: 'agent',
      text: '[原文](' + mr + '10) ' + mr + '12 ' + mr.replace('invalid', 'invalid.example') + '7',
    }),
  )
  assert.deepEqual(
    r.detail(id, true).mergeRequests?.map((x) => x.number),
    [12, 10],
  )
  const numbers = () => r.detail(id, true).mergeRequests?.map((x) => x.number)
  for (const [number, time] of [
    [4, 400],
    [3, 300],
    [2, 200],
    [1, 200],
    [4, 100],
  ]) {
    write.run(id, JSON.stringify({ role: 'agent', time, text: mr + number }))
  }
  assert.deepEqual(numbers(), [4, 3, 1, 2, 12, 10])
  write.run(id, JSON.stringify({ role: 'user', id: 'latest', time: 500, text: mr + '2' }))
  assert.deepEqual(numbers(), [2, 4, 3, 1, 12, 10])
})
