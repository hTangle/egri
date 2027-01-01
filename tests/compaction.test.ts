import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate as tick, setTimeout as wait } from 'node:timers/promises'
import { claude } from '../server/runtime/claude.ts'
import { interruptedCompact, watchCompaction } from '../server/runtime/compact-watch.ts'
import { Runtime } from '../server/runtime/manager.ts'
import type { Frame } from '../server/runtime/protocol.ts'
import { Turn } from '../server/runtime/turn.ts'
import { Store, secret } from '../server/store.ts'

const policy =
  'Your input contains sensitive content. Please revise it and try again. (private reason code)'
function driver(file?: string, text = '/compact') {
  const turn = new Turn({ native() {}, save() {}, event() {} })
  const errors: (string | undefined)[] = []
  let stop: (() => void) | undefined
  const adapter = claude(
    { agent: 'claude', directory: '/', text, nativeId: 'a' },
    {
      ...turn.output,
      write() {},
      watchCompact(id, receive) {
        if (file) stop = watchCompaction(file, id, receive)
      },
      done(error) {
        stop?.()
        turn.close()
        errors.push(error)
      },
    },
  )
  adapter.start()
  const system = (fields: Frame) =>
    adapter.receive({ type: 'system', subtype: 'status', session_id: 'a', ...fields })
  return { turn, errors, system, receive: adapter.receive, close: () => stop?.() }
}

test('恢复时的空通知不能在 15 秒后中断手动压缩或原生自动压缩', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 15000 })
  const empty = { type: 'result', subtype: 'success', num_turns: 0, session_id: 'a', result: '' }
  for (const text of ['/compact', '继续检查']) {
    for (const notificationFirst of [true, false]) {
      const d = driver(undefined, text)
      d.system({ subtype: 'init' })
      if (notificationFirst) {
        d.receive(empty)
        t.mock.timers.tick(text === '/compact' ? 20000 : 1000)
      }
      d.system({ status: 'compacting' })
      if (!notificationFirst) d.receive(empty)
      t.mock.timers.tick(90000)
      assert.deepEqual(d.errors, [])
      d.system({ status: null, compact_result: 'success' })
      d.system({ subtype: 'init' })
      d.receive(text === '/compact' ? empty : { ...empty, num_turns: 1, result: '完成' })
      t.mock.timers.tick(20000)
      assert.deepEqual(d.errors, [undefined])
    }
  }
  const d = driver(undefined, '普通指令')
  d.turn.startDeadline()
  d.system({ subtype: 'init' })
  d.receive(empty)
  d.system({ status: 'compacting', parent_agent_id: 'child' })
  t.mock.timers.tick(30 * 60000 - 1)
  assert.deepEqual(d.errors, [])
  assert.equal(d.turn.stopped, false)
  t.mock.timers.tick(1)
  assert.equal(d.turn.timedOut, true)
  d.turn.close()
})

test('Claude 手动压缩先于 init，重试独立计时，成功零轮直接结束', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 15000 })
  const { turn, errors, system, receive } = driver()
  system({ status: 'compacting' })
  t.mock.timers.tick(2500)
  system({ status: 'compacting' })
  system({ subtype: 'api_retry', attempt: 1, error_status: 502, error: 'server_error' })
  assert.equal(errors.length, 0)
  assert.equal(turn.progress.phase, 'compacting')
  assert.equal(turn.compaction?.retries, 1)
  system({ subtype: 'api_retry', attempt: 2, error_status: 429, error: 'rate_limit' })
  assert.equal(turn.compaction?.reason, '模型限流')
  t.mock.timers.tick(1000)
  system({ status: null, compact_result: 'success' })
  system({ subtype: 'init' })
  system({ subtype: 'compact_boundary' })
  receive({ type: 'result', subtype: 'success', num_turns: 0, session_id: 'a', result: '' })
  t.mock.timers.tick(3000)
  assert.deepEqual(errors, [undefined])
  assert.deepEqual(turn.compaction, { state: 'completed', elapsedMs: 3500, retries: 2, reason: undefined })
})

test('明确拒绝后结束本轮，只显示固定原因，子会话和正文不触发', () => {
  const d = driver()
  d.system({ subtype: 'init' })
  d.receive({ type: 'assistant', message: { content: [{ type: 'text', text: policy }] } })
  d.system({ status: 'compacting' })
  d.system({ parent_tool_use_id: 'child', subtype: 'api_retry', error_status: 403 })
  assert.equal(d.errors.length, 0)
  d.system({ status: null, compact_result: 'failed', compact_error: policy })
  assert.equal(d.errors.length, 1)
  assert.match(d.errors[0]!, /敏感内容/)
  assert.equal(d.turn.compaction?.state, 'failed')
  assert.doesNotMatch(JSON.stringify([d.turn.compaction, d.errors]), /private reason/)
})

test(
  'Gateway 仅匹配本次本会话，忽略旧行、半行、其他请求和路由中间失败，明确拒绝时停止',
  { timeout: 4500 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'egri-cp-'))
    const path = join(dir, 'usage.jsonl')
    const line = (fields: Frame) =>
      JSON.stringify({
        agent: 'claude',
        kind: 'compact',
        native_session: 'a',
        status: 502,
        t: new Date().toISOString(),
        err: policy,
        ...fields,
      }) + '\n'
    writeFileSync(path, line({}))
    const d = driver(path)
    t.after(() => {
      d.close()
      rmSync(dir, { force: true, recursive: true })
    })
    d.system({ status: 'compacting' })
    const add = (fields: Frame) => appendFileSync(path, line(fields))
    add({ native_session: 'b' })
    add({ kind: 'title' })
    add({ agent: 'codex' })
    add({ t: '2020-01-01T00:00:00Z' })
    add({ status: 200 })
    add({ handed_on: true, err: 'timeout' })
    add({ err: 'server error' })
    add({ err: 'server error again' })
    const partial = line({ handed_on: true })
    appendFileSync(path, partial.slice(0, -2))
    for (let i = 0; i < 100 && d.turn.compaction?.retries !== 1; i++) await wait(15)
    assert.equal(d.errors.length, 0)
    assert.equal(d.turn.compaction?.retries, 1)
    appendFileSync(path, partial.slice(-2))
    for (let i = 0; i < 100 && !d.errors.length; i++) await wait(15)
    assert.equal(d.errors.length, 1)
    assert.equal(d.turn.compaction?.state, 'failed')
    assert.match(d.errors[0]!, /敏感内容/)
  },
)

test('交接只产生可编辑摘要，保留原任务且不继承 Full Access、审批和原生会话，失败暂停队列', async (t) => {
  const store = new Store(':memory:', secret())
  const directory = realpathSync(tmpdir())
  let count = 0
  let finish!: () => void
  const runtime = new Runtime(store, {
    roots: [directory],
    files: { claude: 'test' },
    run: async (_, p, out) => {
      count++
      out.native('original')
      out.step('x', {
        name: 'Write',
        input: { file_path: 'private-file' },
        output: 'sensitive-tool-output',
        status: 'completed',
      })
      out.finish('r', '工作进度：已建立检查项。')
      out.compact?.({ state: 'running', retries: 1 })
      await new Promise<void>((resolve) => {
        finish = resolve
      })
      out.compact?.({ state: 'failed', retries: 1, reason: '请求被拒绝' })
      return '压缩失败'
    },
  })
  t.after(async () => {
    finish?.()
    await runtime.shutdown()
    store.db.close()
  })
  const { id } = runtime.request({
    op: 'spawn',
    id: 'local',
    directory,
    agent: 'claude',
    permission: 'full-access',
    confirmFullAccess: true,
    model: 'ds-1214',
  }) as { id: string }
  const create = () => (runtime.request({ op: 'handoff', id }) as { id: string }).id
  assert.throws(create, /还没有/)
  await runtime.request({ op: 'send', id, text: '检查构建流程', fullAccess: true })
  await runtime.request({ op: 'send', id, text: 'queued-private', fullAccess: true, delivery: 'queue' })
  assert.throws(() => runtime.request({ op: 'handoff', id }, () => {}, 'feishu'), /工作台/)
  assert.throws(
    () =>
      runtime.request({ op: 'handoff', id }, () => {
        throw Error('revoked')
      }),
    /revoked/,
  )
  const next = runtime.detail(create())
  assert.equal(runtime.detail(id).session.thinking, true)
  assert.equal(next.session.model, 'ds-1214')
  assert.equal(next.session.permission, 'default')
  assert.equal(next.session.nativeId, undefined)
  assert.equal(next.messages.length, 0)
  assert.deepEqual(next.session.links, [])
  assert.ok(next.reviewDraft?.personal)
  const text = next.reviewDraft!.text
  assert.match(text, /检查构建流程/)
  assert.match(text, /已建立检查项/)
  assert.match(text, /原任务仍在运行/)
  assert.doesNotMatch(text, /queued-private|sensitive-tool-output|private-file/)
  finish()
  await tick()
  assert.equal(runtime.detail(id).compaction?.state, 'failed')
  assert.ok(runtime.detail(id).queue?.paused)
  assert.equal(count, 1)
})

test('旧轮次只显示最近一段失败压缩，不合并正常请求之前的重试或其他会话', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'egri-compact-old-'))
  const file = join(dir, 'usage.jsonl')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const append = (at: number, fields: Frame = {}) =>
    appendFileSync(
      file,
      JSON.stringify({
        native_session: 'test-session',
        agent: 'claude',
        kind: 'compact',
        status: 502,
        err: policy,
        t: new Date(at).toISOString(),
        ms: 120,
        ...fields,
      }) + '\n',
    )
  append(100)
  append(1000, { kind: undefined, status: 200 })
  append(1500, { handed_on: true })
  append(2500)
  append(3100, { native_session: 'other' })
  append(4200, { status: 499, err: 'aborted' })
  const prev = interruptedCompact(file, 'test-session', 50, 5000)
  assert.equal(prev?.retries, 1)
  assert.equal(prev?.elapsedMs, 1820)
  assert.ok(prev?.historical)
  assert.equal(interruptedCompact(file, 'test-session', 4000, 5000), undefined)
  assert.equal(interruptedCompact(file, 'other', 50, 1200), undefined)
  append(4900, { status: 200 })
  assert.equal(interruptedCompact(file, 'test-session', 50, 5500), undefined)
})

test('只有压缩终态时仍可确认压缩结果，重复边界不能清零耗时', () => {
  const d = driver()
  d.system({ status: null, compact_result: 'failed', compact_error: policy })
  assert.equal(d.turn.compaction?.state, 'failed')
  assert.match(d.turn.compaction?.reason ?? '', /敏感/)
  const ok = driver()
  ok.system({ status: null, compact_result: 'success' })
  assert.equal(ok.turn.compaction?.state, 'completed')
  ok.system({ subtype: 'compact_boundary' })
  assert.equal(ok.turn.compaction?.state, 'completed')
})
