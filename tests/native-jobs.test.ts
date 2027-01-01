import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
  mkdirSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { codex } from '../server/runtime/codex.ts'
import { opencode } from '../server/runtime/opencode.ts'
import { Turn } from '../server/runtime/turn.ts'
import type { Frame } from '../server/runtime/protocol.ts'
import type { RemoteMessage } from '../shared.ts'

function setup(agent: 'codex' | 'opencode', openCodeData?: string) {
  const saved: RemoteMessage[] = [],
    ends: (string | undefined)[] = [],
    sent: Frame[] = []
  const turn = new Turn({
    native() {},
    approvalScope: { agent, entry: 'web', configured: 'default', requested: 'default', granted: 'default' },
    save(m) {
      saved.push(m)
    },
    event() {},
  })
  const adapter = { codex, opencode }[agent](
    { agent, text: 'test', directory: '/project' },
    {
      ...turn.output,
      openCodeData,
      write(m) {
        sent.push(m)
      },
      done(error) {
        ends.push(error)
        turn.close()
        adapter.dispose?.()
      },
    },
  )
  adapter.start()
  adapter.receive({ id: 1, result: {} })
  adapter.receive({
    id: 2,
    result: {
      thread: { id: 't' },
      sessionId: 's',
      sandbox: { type: 'workspaceWrite' },
      approvalPolicy: 'untrusted',
    },
  })
  if (agent === 'codex') adapter.receive({ id: 3, result: { turn: { id: 'r' } } })
  function emit(method: string, params: Frame) {
    adapter.receive({ method, params: { threadId: 't', turnId: 'r', sessionId: 's', ...params } })
  }
  return { adapter, turn, saved, ends, sent, emit }
}

test('Codex preserves concurrent yielded commands after the reply, scopes and bounds output, settles only after the final exit', async () => {
  const { turn, saved, emit, ends } = setup('codex')
  const item = { id: 'a', type: 'commandExecution', command: 'test' }
  emit('item/started', { item })
  assert.equal(turn.progress.background, undefined)
  emit('item/started', { item: { ...item, id: 'b' } })
  emit('item/started', { item: { id: 'text', type: 'agentMessage' } })
  emit('item/completed', { item: { id: 'text', type: 'agentMessage', text: 'START' } })
  emit('turn/completed', { turn: { id: 'r', status: 'completed' } })
  assert.equal(turn.progress.background, 2)
  const [a, b] = turn.workNow.jobs
  assert.equal(turn.workNow.jobs.length, 2)
  assert.equal(turn.progress.phase, 'background')
  assert.equal('read' in a, false)
  assert.equal('call' in a, false)
  const delta = 'item/commandExecution/outputDelta'
  emit(delta, { itemId: 'a', delta: 'foreign', threadId: 'other' })
  emit(delta, { itemId: 'a', delta: 'foreign', turnId: 'other' })
  emit(delta, { itemId: 'a', delta: 'x'.repeat(9000) + 'TEST' })
  emit(delta, { itemId: 'b', delta: 'password=hidden' })
  const tail = await turn.taskTail(a.id)
  assert.equal(tail.bytes, 9004)
  assert.equal(tail.output.length, 8192)
  assert.equal(tail.truncated, true)
  assert.ok(tail.output.endsWith('TEST'))
  assert.doesNotMatch((await turn.taskTail(b.id)).output, /password|hidden/)
  emit('item/completed', { item: { ...item, exitCode: 0, aggregatedOutput: 'final' } })
  await assert.rejects(turn.taskTail(a.id))
  assert.equal(ends.length, 0)
  assert.equal(turn.progress.background, 1)
  emit('item/completed', { item: { ...item, id: 'b', exitCode: 1 } })
  assert.equal(saved.at(-1)?.step?.status, 'failed')
  assert.deepEqual(ends, [undefined])
})

test('Codex follows only its own child, ignores reasoning and uses a metadata-only status check', async () => {
  const { turn, emit, ends, sent } = setup('codex')
  const item = {
    type: 'collabAgentToolCall',
    tool: 'spawnAgent',
    id: 'call',
    status: 'completed',
    receiverThreadIds: ['child'],
  }
  emit('item/completed', { item: { ...item, senderThreadId: 'another' } })
  assert.equal(turn.progress.background, undefined)
  emit('item/completed', { item: { ...item, senderThreadId: 't' } })
  emit('turn/completed', { turn: { id: 'r', status: 'completed' } })
  assert.equal(sent.at(-1)?.method, 'thread/read')
  assert.deepEqual(sent.at(-1)?.params, { threadId: 'child', includeTurns: false })
  emit('item/reasoning/textDelta', { threadId: 'child', delta: 'private' })
  emit('item/agentMessage/delta', { threadId: 'other', delta: 'other' })
  emit('item/agentMessage/delta', { threadId: 'child', delta: 'update' })
  assert.equal((await turn.taskTail(turn.workNow.jobs[0].id)).output, 'update')
  emit('turn/completed', { threadId: 'child', turn: { status: 'completed' } })
  assert.deepEqual(ends, [undefined])
})

test('OpenCode matches the session, refuses links and stale rows, waits for the continuation to go idle', async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-oc-job-')))
  const root = join(dir, 'opencode')
  const path = join(root, 'shell', 'global')
  mkdirSync(path, { recursive: true })
  const db = new DatabaseSync(join(root, 'opencode.db'))
  const { turn, adapter, saved, ends, emit } = setup('opencode', dir)
  t.after(() => {
    adapter.dispose?.()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE session_v2(id TEXT,directory TEXT,project_id TEXT,time_idle INTEGER);
    CREATE TABLE job(id TEXT,kind TEXT,child_session_id TEXT,session_id TEXT,notification_id TEXT,time_created INTEGER);
    CREATE TABLE session_inbox(id TEXT,session_id TEXT);
    CREATE TABLE session_message(id TEXT,session_id TEXT,type TEXT,seq INTEGER,data TEXT);
    INSERT INTO session_v2 VALUES ('s','/project','global',1), ('other','/project','global',1);
    INSERT INTO job VALUES ('sh_past','shell',NULL,'s','old',1), ('sh_other','shell',NULL,'other','foreign',${Date.now()}), ('sh_ok','shell',NULL,'s','note',${Date.now()});`)
  const update = {
    sessionUpdate: 'tool_call_update',
    status: 'completed',
    toolCallId: 'tool',
    name: 'shell',
  }
  const launch = (shellID: string) =>
    emit('session/update', {
      update: { ...update, rawOutput: { metadata: { status: 'running', shellID } } },
    })
  launch('sh_other')
  launch('sh_past')
  launch('../sh_ok')
  assert.equal(turn.progress.background, undefined)
  launch('sh_ok')
  adapter.receive({ id: 3, result: { stopReason: 'end_turn' } })
  assert.equal(turn.progress.background, 1)
  const id = turn.workNow.jobs[0].id
  const file = join(path, 'sh_ok.out')
  symlinkSync(join(root, 'opencode.db'), file)
  await assert.rejects(turn.taskTail(id))
  unlinkSync(file)
  writeFileSync(file, 'part one')
  assert.equal((await turn.taskTail(id)).output, 'part one')
  db.exec(`INSERT INTO session_message VALUES ('old','s','idle',9,'{}');
    INSERT INTO session_inbox VALUES ('note','s');
    DELETE FROM job WHERE id='sh_ok';`)
  await sleep(200)
  assert.equal(turn.progress.background, 1)
  assert.equal(ends.length, 0)
  db.exec(`INSERT INTO session_message VALUES ('note','s','synthetic',10,'{"metadata":{"jobID":"sh_ok","state":"completed","exit":0}}');
    DELETE FROM session_inbox;`)
  for (let i = 0; i < 60 && turn.progress.background; i++) await sleep(60)
  assert.equal(turn.progress.background, undefined)
  assert.equal(saved.at(-1)?.step?.output, 'part one')
  assert.equal(ends.length, 0)
  emit('session/update', {
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'finished' } },
  })
  db.exec("INSERT INTO session_message VALUES ('idle','s','idle',12,'{}')")
  for (let i = 0; i < 60 && !ends.length; i++) await sleep(60)
  assert.deepEqual(ends, [undefined])
  assert.equal(saved.at(-1)?.text, 'finished')
})

test('Codex follows two parallel children through startup idle, per-command consent and independent exits', async (t) => {
  const { turn, adapter, emit, ends, sent, saved } = setup('codex')
  t.after(() => {
    adapter.dispose?.()
    turn.close()
  })
  for (const threadId of ['alpha', 'bravo']) {
    emit('item/completed', {
      item: {
        type: 'collabAgentToolCall',
        tool: 'spawnAgent',
        status: 'completed',
        id: 'spawn-' + threadId,
        senderThreadId: 't',
        receiverThreadIds: [threadId],
        agentsStates: { [threadId]: { status: 'pendingInit' } },
      },
    })
    emit('thread/status/changed', { threadId, status: { type: 'idle' } })
  }
  emit('turn/completed', { turn: { id: 'r', status: 'completed' } })
  assert.deepEqual(
    turn.workNow.jobs.map((j) => j.state),
    ['pending', 'pending'],
  )
  const [a, b] = turn.workNow.jobs
  const cwd = '/project'
  const command = 'cat file'
  for (const threadId of ['alpha', 'bravo']) {
    const turnId = threadId + '-turn'
    emit('turn/started', { threadId, turn: { id: turnId } })
    emit('item/started', { threadId, turnId, item: { type: 'commandExecution', id: 'same', command, cwd } })
  }
  const lookup = sent.find((row) => row.method === 'thread/read')
  adapter.receive({
    id: lookup!.id,
    result: { thread: { id: 'alpha', parentThreadId: 't', status: { type: 'idle' } } },
  })
  assert.equal(turn.progress.background, 2)
  const ask = (id: number, threadId: string, override: Frame = {}) =>
    adapter.receive({
      id,
      method: 'item/commandExecution/requestApproval',
      params: { threadId, turnId: threadId + '-turn', itemId: 'same', command, cwd, ...override },
    })
  ask(10, 'unknown')
  ask(11, 'alpha', { turnId: 'bravo-turn' })
  ask(12, 'alpha', { command: 'other' })
  ask(13, 'alpha', { cwd: '/different' })
  assert.equal(turn.approvals.length, 0)
  assert.ok(sent.slice(-4).every((row) => JSON.stringify(row.result) === '{"decision":"decline"}'))
  ask(14, 'alpha')
  ask(15, 'bravo')
  assert.equal(turn.approvals.length, 2)
  const [first, second] = turn.approvals
  assert.ok(first.scope?.child && second.scope?.child)
  assert.notEqual(first.scope.parent, second.scope.parent)
  turn.decide(second.id, false)
  assert.equal(sent.at(-1)?.id, 15)
  assert.deepEqual(sent.at(-1)?.result, { decision: 'decline' })
  turn.decide(first.id, true)
  assert.equal(sent.at(-1)?.id, 14)
  assert.deepEqual(sent.at(-1)?.result, { decision: 'accept' })
  assert.deepEqual(
    turn.workNow.jobs.map((j) => j.state),
    ['running', 'running'],
  )
  const alpha = { threadId: 'alpha', turnId: 'alpha-turn' }
  emit('item/completed', {
    ...alpha,
    item: { type: 'commandExecution', id: 'same', status: 'completed', exitCode: 0 },
  })
  emit('item/agentMessage/delta', { ...alpha, itemId: 'msg', delta: 'A' })
  emit('item/agentMessage/delta', { ...alpha, turnId: 'prior', itemId: 'msg', delta: 'stale' })
  emit('item/completed', { ...alpha, item: { type: 'agentMessage', id: 'msg', text: 'A' } })
  emit('item/completed', {
    threadId: 'bravo',
    turnId: 'bravo-turn',
    item: { type: 'agentMessage', id: 'msg', text: 'B' },
  })
  emit('turn/completed', { ...alpha, turn: { id: 'other', status: 'completed' } })
  assert.equal((await turn.taskTail(a.id)).output, 'A')
  assert.equal((await turn.taskTail(b.id)).output, 'B')
  emit('turn/completed', { ...alpha, turn: { id: 'alpha-turn', status: 'completed' } })
  await assert.rejects(turn.taskTail(a.id))
  assert.equal(turn.progress.background, 1)
  assert.equal(ends.length, 0)
  emit('turn/completed', { threadId: 'bravo', turn: { id: 'bravo-turn', status: 'interrupted' } })
  assert.equal(saved.at(-1)?.step?.status, 'interrupted')
  assert.deepEqual(ends, [undefined])
})

test('OpenCode isolates parallel agent sessions and only saves public replies of verified children', async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-child-')))
  const root = join(dir, 'opencode')
  mkdirSync(root)
  const db = new DatabaseSync(join(root, 'opencode.db'))
  const { turn, adapter, emit, ends, saved } = setup('opencode', dir)
  t.after(() => {
    adapter.dispose?.()
    turn.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE session_v2(id TEXT,directory TEXT,project_id TEXT,time_idle INTEGER,parent_id TEXT);
    CREATE TABLE job(id TEXT,kind TEXT,child_session_id TEXT,session_id TEXT,notification_id TEXT,time_created INTEGER);
    CREATE TABLE session_message(id TEXT,session_id TEXT,type TEXT,seq INTEGER,data TEXT);
    CREATE TABLE session_part(session_id TEXT,message_id TEXT,type TEXT,ordinal INTEGER,data TEXT);
    INSERT INTO session_v2 VALUES ('s','/project','global',1,NULL);`)
  for (const id of ['ses_alpha', 'ses_bravo']) {
    db.prepare("INSERT INTO session_v2 VALUES (?,'/project','global',1,'s')").run(id)
    db.prepare("INSERT INTO job VALUES (?,'subagent',?,'s',?,?)").run(id, id, 'note_' + id, Date.now())
    db.prepare("INSERT INTO session_message VALUES ('reply',?,'assistant',1,'{}')").run(id)
    db.prepare("INSERT INTO session_part VALUES (?,'reply','text',1,?), (?,'reply','reasoning',2,?)").run(
      id,
      JSON.stringify({ text: id }),
      id,
      JSON.stringify({ text: 'hidden' }),
    )
    emit('session/update', {
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_' + id,
        name: 'subagent',
        status: 'completed',
        rawOutput: { metadata: { status: 'running', sessionID: id } },
      },
    })
  }
  adapter.receive({ id: 3, result: { stopReason: 'end_turn' } })
  assert.equal(turn.progress.background, 2)
  const [a, b] = turn.workNow.jobs
  assert.equal((await turn.taskTail(a.id)).output, 'ses_alpha')
  assert.equal((await turn.taskTail(b.id)).output, 'ses_bravo')
  db.exec("UPDATE session_v2 SET parent_id='other' WHERE id='ses_alpha'")
  assert.equal((await turn.taskTail(a.id)).output, '')
  assert.equal((await turn.taskTail(b.id)).output, 'ses_bravo')
  db.exec(`BEGIN;
    UPDATE session_v2 SET parent_id='s' WHERE id='ses_alpha';
    DELETE FROM job;
    INSERT INTO session_message VALUES ('note_ses_alpha','s','synthetic',10,'{"metadata":{"childID":"ses_alpha","state":"completed"}}'),
      ('note_ses_bravo','s','synthetic',11,'{"metadata":{"childID":"ses_bravo","state":"failed"}}'),('idle','s','idle',12,'{}');
    COMMIT;`)
  for (let i = 0; i < 65 && !ends.length; i++) await sleep(60)
  assert.deepEqual(ends, [undefined])
  assert.deepEqual(
    saved.filter((row) => row.step?.output).map((row) => [row.step?.output, row.step?.status]),
    [
      ['ses_alpha', 'completed'],
      ['ses_bravo', 'failed'],
    ],
  )
})

for (const agent of ['codex', 'opencode'] as const) {
  test(agent + ' tracks quiet commands independently, checks the lease and resumes the idle clock', (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
    const { turn, emit, adapter } = setup(agent)
    let alive = true,
      checks = 0
    turn.output.verifyWork!(() => {
      checks++
      return alive
    })
    turn.startDeadline()
    const tick = (n: number) => t.mock.timers.tick(n * 60000)
    function command(id: string, done = false) {
      if (agent === 'codex')
        emit(done ? 'item/completed' : 'item/started', {
          item: { id, type: 'commandExecution', command: 'test' },
        })
      else
        emit('session/update', {
          update: {
            sessionUpdate: done ? 'tool_call_update' : 'tool_call',
            name: 'shell',
            kind: 'execute',
            toolCallId: id,
            status: done ? 'completed' : 'in_progress',
          },
        })
    }
    command('a')
    command('b')
    command('b')
    tick(150)
    assert.ok(checks > 0)
    assert.equal(turn.stopped, false)
    assert.equal(turn.progress.executing, 2)
    assert.equal(turn.remaining, undefined)
    assert.equal(turn.workNow.waitingFor, 'tool')
    assert.equal(turn.workNow.sinceProgressMs, 150 * 60000)
    command('a', true)
    tick(30)
    assert.equal(turn.progress.executing, 1)
    assert.equal(turn.warning, undefined)
    alive = false
    tick(20)
    assert.equal(turn.workNow.waitingFor, 'verify')
    alive = true
    tick(10)
    assert.equal(turn.stopped, false)
    assert.equal(turn.warning, undefined)
    command('b', true)
    command('b') // delayed duplicate must not reacquire the lease
    assert.equal(turn.progress.executing, undefined)
    assert.deepEqual(turn.remaining, { idleMs: 1800000 })
    tick(30)
    assert.equal(turn.timedOut, true)
    adapter.dispose?.()
  })
}

test('an unmatched running label or an exited shell cannot suppress inactivity indefinitely', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const { turn, emit, adapter } = setup('opencode')
  turn.output.verifyWork!(() => false)
  turn.startDeadline()
  const update = {
    sessionUpdate: 'tool_call_update',
    status: 'in_progress',
    toolCallId: 'shell-id',
    name: 'shell',
  }
  emit('session/update', { update })
  t.mock.timers.tick(29 * 60000)
  emit('session/update', { update })
  emit('session/update', {
    sessionId: 'another',
    update: { ...update, toolCallId: 'another', name: 'Read' },
  })
  t.mock.timers.tick(60000)
  assert.equal(turn.timedOut, true)
  adapter.dispose?.()
})

test('ACP output beyond the visible prefix advances the idle clock, replaying the same snapshot does not', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const { turn, emit, adapter, saved } = setup('opencode')
  turn.output.verifyWork!(() => false)
  turn.startDeadline()
  const push = (tail: string) =>
    emit('session/update', {
      update: {
        sessionUpdate: 'tool_call_update',
        status: 'in_progress',
        name: 'shell',
        toolCallId: 'k',
        rawOutput: { output: 'x'.repeat(14000) + tail },
      },
    })
  push('before')
  const preview = saved.at(-1)?.step?.output
  assert.ok(preview?.includes('已截断'))
  t.mock.timers.tick(29 * 60000)
  push('after!')
  assert.equal(saved.at(-1)?.step?.output, preview)
  assert.equal(turn.workNow.sinceProgressMs, 0)
  assert.equal(turn.warning, undefined)
  t.mock.timers.tick(29 * 60000)
  push('after!')
  assert.equal(turn.timedOut, false)
  assert.equal(turn.workNow.sinceProgressMs, 29 * 60000)
  t.mock.timers.tick(60000)
  assert.equal(turn.timedOut, true)
  adapter.dispose?.()
})

test('standalone development worker protects only matching native tool lifetimes', async () => {
  const { WorkerActivity } = await import('../server/runtime/native-work.ts')
  const work = new WorkerActivity()
  const block = { type: 'tool_use', id: 'a', name: 'Bash' }
  const start = { type: 'assistant', message: { content: [block] } }
  work.receive({ ...start, isReplay: true })
  work.receive({ type: 'item.started', item: { id: 'other', type: 'reasoning' } })
  assert.equal(work.busy(), false)
  work.receive(start)
  work.receive({ type: 'item.started', item: { id: 'b', type: 'command_execution' } })
  work.receive({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a' }] } })
  assert.equal(work.busy(), true)
  work.receive({ type: 'item.completed', item: { id: 'b' } })
  assert.equal(work.busy(), false)
})

test('ACP can omit in_progress, but a CLI process alone cannot extend the turn', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const { turn, emit, adapter } = setup('opencode')
  turn.output.verifyWork!(() => true)
  turn.startDeadline()
  const call = { toolCallId: 'quiet', name: 'shell', kind: 'execute' }
  emit('session/update', { update: { sessionUpdate: 'tool_call', ...call } })
  t.mock.timers.tick(40 * 60000)
  assert.equal(turn.timedOut, false)
  emit('session/update', { update: { sessionUpdate: 'tool_call_update', ...call, status: 'completed' } })
  t.mock.timers.tick(30 * 60000)
  assert.equal(turn.timedOut, true)
  adapter.dispose?.()
})
