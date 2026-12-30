import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { test, type TestContext } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { Store, secret } from '../server/store.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { claude } from '../server/runtime/claude.ts'
import type { Prompt, Output, Frame } from '../server/runtime/protocol.ts'
import { topicFixture } from './topic-fixture.ts'

const directory = realpathSync(tmpdir())
const main = 'provider/main'
const alternate = 'provider/compact'
const rejection = { compact_error: 'Your input contains sensitive content. private details' }

// Drive the actual root adapter and replicate execute's close-before-child-exit order.
function reject(p: Prompt, out: Output, fields: Frame = rejection, events: Frame[] = []) {
  let error: string | undefined
  const adapter = claude(p, {
    ...out,
    write() {},
    done(reason) {
      error = reason
      out.close()
    },
  })
  const id = adapter.args.at(-1)!
  adapter.start()
  adapter.receive({ type: 'system', subtype: 'init', session_id: id })
  const status = { type: 'system', subtype: 'status', session_id: id }
  for (const event of events) adapter.receive({ ...status, ...event })
  adapter.receive({ ...status, status: 'compacting' })
  adapter.receive({ ...status, status: null, compact_result: 'failed', ...fields })
  return error
}

function complete(p: Prompt, out: Output) {
  out.native(p.nativeId!)
  if (p.manualCompact) {
    out.compact?.({ state: 'running', retries: 0 })
    out.finish('hidden', '不应显示的摘要')
    out.compact?.({ state: 'completed', retries: 0 })
  } else out.finish('result', '完成剩余工作')
  out.close()
}

type Phase = (
  p: Prompt,
  out: Output,
  n: number,
  signal: AbortSignal,
) => string | undefined | Promise<string | undefined>
function setup(t: TestContext, phase: Phase, model = alternate) {
  const store = new Store(':memory:', secret())
  const prompts: Prompt[] = []
  const runtime = new Runtime(store, {
    roots: [directory],
    files: { claude: 'test' },
    run: async (_, p, out, signal) => {
      prompts.push(p)
      return phase(p, out, prompts.length, signal)
    },
  })
  const { id } = runtime.request({ op: 'spawn', id: 'local', directory, agent: 'claude', model: main }) as {
    id: string
  }
  runtime.request({ op: 'change', id, field: 'effort', value: 'high' })
  if (model) runtime.request({ op: 'change', id, field: 'compactModel', value: model })
  t.after(async () => {
    await runtime.shutdown()
    store.db.close()
  })
  const send = async (guard = () => {}) => {
    await runtime.request({ op: 'send', id, text: '执行测试任务' }, guard)
    await tick()
    return runtime.detail(id)
  }
  return { id, runtime, store, prompts, send }
}

test('原生压缩收到内容拒绝后只恢复一次，压缩不带工具、权限或原指令，主模型接续原会话并分别计量', async (t) => {
  const signals = new Set<AbortSignal>()
  const f = setup(t, (p, out, n, signal) => {
    signals.add(signal)
    out.usage({ input: n * 10, output: n })
    if (n === 1) {
      out.step('a', { name: 'Edit', status: 'completed' })
      return reject(p, out)
    }
    complete(p, out)
    return undefined
  })
  const d = await f.send()
  assert.deepEqual(
    f.prompts.map((p) => p.model),
    [main, alternate, main],
  )
  assert.equal(signals.size, 1)
  const [, compact, resume] = f.prompts
  assert.ok(compact.manualCompact)
  assert.match(compact.text, /^\/compact /)
  assert.equal(compact.effort, undefined)
  assert.equal(compact.permission, 'default')
  for (const p of [compact, resume]) {
    assert.equal(p.nativeId, d.session.nativeId)
    assert.equal(p.requestTitle, undefined)
    assert.equal(p.schedule, undefined)
    assert.equal(p.images, undefined)
    assert.doesNotMatch(p.text, /执行测试任务/)
  }
  assert.equal(resume.effort, 'high')
  assert.equal(d.session.model, main)
  assert.equal(d.compaction?.model, alternate)
  assert.ok(d.compaction?.recovery?.resumed)
  assert.match(d.compaction.recovery.reason, /敏感内容/)
  assert.doesNotMatch(JSON.stringify(d), /private details|不应显示的摘要/)
  assert.deepEqual(
    d.messages.map((m) => m.role),
    ['user', 'tool', 'agent'],
  )
  assert.deepEqual(d.usage?.cumulative, { input: 60, output: 6, turns: 1 })
  assert.deepEqual(
    f.store.db
      .prepare('SELECT state,input,model FROM calls ORDER BY rowid')
      .all()
      .map((r) => [r.state, r.input, r.model]),
    [
      ['failed', 10, main],
      ['done', 20, alternate],
      ['done', 30, main],
    ],
  )
})

test('主模型或压缩模型再次失败、压缩结果不确定时不循环，暂停后续消息', async (t) => {
  for (const mode of ['再次拒绝', '未确认', '续接失败']) {
    const f = setup(t, async (p, out, n) => {
      if (n === 1) {
        await tick()
        return reject(p, out)
      }
      if (n === 2 && mode === '未确认') {
        out.close()
        return undefined
      }
      if (n === 2 && mode === '续接失败') {
        complete(p, out)
        return undefined
      }
      return reject(p, out)
    })
    const sent = f.send()
    await f.runtime.request({ op: 'send', id: f.id, text: '后续', delivery: 'queue' })
    await sent
    await tick()
    const d = f.runtime.detail(f.id)
    assert.equal(f.prompts.length, mode === '续接失败' ? 3 : 2)
    assert.equal(d.messages.at(-1)?.role, 'error')
    assert.ok(d.queue?.paused)
    assert.equal(d.queue.items.length, 1)
  }
})

test('审批、未完成的工具、插入未确认、权限拒绝、仅正文或非独立模型都不触发恢复', async (t) => {
  for (const mode of ['审批', '工具', '不明', '插入', '拒绝', '仅正文', '无配置', '同模型', '未决提问']) {
    const f = setup(
      t,
      (p, out) => {
        if (mode === '审批') out.ask('request', 'Write', { path: 'a' }, () => {})
        if (mode === '未决提问') out.question?.('question', 'AskUserQuestion', [], () => {})
        if (mode === '工具' || mode === '不明')
          out.step('x', { name: 'Write', status: mode === '工具' ? 'running' : 'unknown' })
        if (mode === '插入') {
          out.steering?.(() => 'await-replay')
          const run = f.runtime.detail(f.id).session
          assert.equal(run.steering, 'ready')
          out.native('test-session')
          f.runtime.request({ op: 'send', id: f.id, text: '追加指令', delivery: 'queue' })
          const queue = f.runtime.detail(f.id).queue!
          f.runtime.request({
            op: 'queue',
            id: f.id,
            action: 'steer',
            revision: queue.revision,
            item: queue.items[0].id,
            turn: run.runningTurn,
          })
        }
        if (mode === '仅正文') {
          out.finish('x', rejection.compact_error)
          return '对话失败'
        }
        return reject(
          mode === '插入' ? { ...p, nativeId: 'test-session' } : p,
          out,
          mode === '拒绝' ? { error_status: 403 } : rejection,
        )
      },
      mode === '无配置' ? '' : mode === '同模型' ? main : alternate,
    )
    const d = await f.send()
    assert.equal(f.prompts.length, 1, mode)
    assert.equal(d.messages.at(-1)?.role, 'error')
    if (mode === '插入') {
      assert.ok(d.queue?.paused)
      assert.match(d.messages.at(-1)!.text, /未确认的指令/)
    }
  }
})

test('原生后台任务未结束或 CLI 权限有变时不续接，已结束的任务允许恢复', async (t) => {
  const start = { subtype: 'task_started', task_id: 'background' }
  const end = { subtype: 'task_notification', task_id: 'background' }
  for (const events of [[start], [start, end], [{ permissionMode: 'plan' }]]) {
    const f = setup(t, (p, out, n) => {
      if (n === 1) return reject(p, out, {}, events)
      complete(p, out)
      return undefined
    })
    await f.send()
    assert.equal(f.prompts.length, events.length === 2 ? 3 : 1)
  }
})

test('恢复前和续接前重新核对登录及预算，停止按钮终止整个恢复', async (t) => {
  for (const mode of ['已撤销', '续接撤销', '预算', '停止']) {
    let revoked = false
    const f = setup(t, async (p, out, n, signal) => {
      if (n === 1) {
        revoked = mode === '已撤销'
        return reject(p, out)
      }
      if (mode === '停止') {
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
        return '停止'
      }
      revoked = true
      complete(p, out)
      return undefined
    })
    if (mode === '预算') f.store.ledger.configure('dev', { ...f.store.ledger.budget('dev'), daily: 2 })
    const d = await f.send(() => {
      if (revoked && mode !== '预算') throw Error('private-revoked')
    })
    if (mode === '停止') {
      assert.equal(d.session.thinking, true)
      await f.runtime.request({ op: 'action', action: 'abort', id: f.id })
      await tick()
    }
    const result = f.runtime.detail(f.id)
    assert.equal(f.prompts.length, mode === '已撤销' ? 1 : 2, mode)
    assert.equal(result.messages.at(-1)?.role, 'error')
    assert.doesNotMatch(result.messages.at(-1)!.text, /private-revoked/)
    assert.equal(f.store.db.prepare("SELECT COUNT(*) n FROM calls WHERE state='running'").get()!.n, 0)
  }
})

test('本人飞书编程话题恢复后沿用话题权限，撤销后不再续接', async (t) => {
  const seen: Prompt[] = []
  let revoke = false
  const f = await topicFixture(async (_, p, out) => {
    seen.push(p)
    if (p.text === '初始') {
      out.native('test-session')
      out.finish('init', '已连接')
      return undefined
    }
    if (p.text === '执行测试任务') return reject(p, out)
    if (p.manualCompact && revoke) f.runtime.request({ op: 'unlink', id, platform: 'feishu' })
    complete(p, out)
    return undefined
  })
  t.after(() => f.close())
  const id = f.create()
  await f.request(f.enable(id))
  await f.send(id, '初始')
  f.runtime.request({ op: 'change', id, field: 'compactModel', value: alternate })
  f.runtime.request({
    op: 'change',
    id,
    field: 'permission',
    value: 'full-access',
    confirmFullAccess: true,
  })
  await f.receive(f.roots[0].id, '执行测试任务')
  await tick()
  assert.deepEqual(
    seen.slice(1).map((p) => p.permission),
    ['default', 'default', 'default'],
  )
  assert.equal(f.runtime.detail(id).messages.at(-1)?.text, '完成剩余工作')
  revoke = true
  await f.receive(f.roots[0].id, '执行测试任务')
  await tick()
  assert.equal(seen.length, 6)
  assert.equal(f.runtime.detail(id).messages.at(-1)?.role, 'error')
})
