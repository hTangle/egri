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
  db.exec(`INSERT INTO session_message VALUES ('note','s','synthetic',10,'{"metadata":{"jobID":"sh_ok","state":"completed","exit":0}}'),('old','s','idle',9,'{}');
    DELETE FROM job WHERE id='sh_ok';`)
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
