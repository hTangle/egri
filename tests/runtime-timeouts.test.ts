import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { test, type TestContext } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { scheduleBinding } from '../shared.ts'
import { Store, key, secret } from '../server/store.ts'
import { Runtime } from '../server/runtime/manager.ts'
import type { Output, Prompt } from '../server/runtime/protocol.ts'

const minute = 60000
function fixture(t: TestContext, agent: 'claude' | 'codex' | 'opencode' = 'claude') {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const directory = realpathSync(tmpdir())
  const store = new Store(':memory:', secret())
  const runs: {
    timing?: Prompt['nativeTiming']
    out: Output
    signal: AbortSignal
    end: (reason?: string) => void
  }[] = []
  const runtime = new Runtime(store, {
    roots: [directory],
    files: { [agent]: 'fake' },
    run: async (_, p, out, signal) => {
      out.native(p.nativeId ?? key())
      return new Promise((resolve) => {
        runs.push({ timing: p.nativeTiming, out, signal, end: resolve })
        signal.addEventListener('abort', () => resolve('CLI 已取消'), { once: true })
      })
    },
  })
  const id = (runtime.request({ op: 'spawn', id: 'local', agent, directory }) as { id: string }).id
  const detail = () => runtime.detail(id)
  const send = (source?: 'feishu') =>
    runtime.request({ op: 'send', id, text: '测试', delivery: 'queue' }, undefined, source)
  t.after(async () => {
    await runtime.shutdown()
    store.db.close()
  })
  return { runtime, id, store, detail, send, runs, advance: (ms: number) => t.mock.timers.tick(ms) }
}

test('网页工具持续推进可跨过半小时，重复快照、计量和空白不延长空闲期限，超时后暂停排队', async (t) => {
  const { send, runs, advance, detail } = fixture(t)
  await send()
  await send()
  const { out, signal } = runs[0]
  advance(29 * minute)
  out.step('lookup', { name: 'Bash', input: { command: 'pwd' } })
  advance(29 * minute)
  assert.equal(signal.aborted, false)
  out.step('lookup', { status: 'completed', output: 'ok' })
  advance(29 * minute)
  out.step('lookup', { status: 'completed', output: 'ok', durationMs: 300 })
  out.phase?.('retrying')
  assert.deepEqual(detail().progress, { phase: 'retrying', elapsedMs: 87 * minute, steps: 1 })
  assert.deepEqual(detail().deadline, { idleMs: minute })
  out.usage({ input: 100, output: 10 })
  out.delta('empty', ' ')
  out.steering?.()
  advance(minute - 1)
  assert.equal(signal.aborted, false)
  advance(1)
  await tick()
  assert.ok(signal.aborted)
  assert.match(detail().messages.at(-1)!.text, /连续 30 分钟/)
  assert.ok(detail().interrupted)
  assert.equal(detail().progress, undefined)
  assert.equal(detail().deadline, undefined)
  assert.deepEqual(detail().outcome?.steps, [{ name: 'Bash', status: 'completed' }])
  assert.equal(detail().outcome?.elapsedMs, 88 * minute)
  assert.ok(detail().queue?.paused)
  assert.equal(runs.length, 1)
})

test('网页流式任务越过两小时，最后一次工具进展后连续空闲 30 分钟才中断', async (t) => {
  const { send, runs, advance, detail } = fixture(t, 'codex')
  await send()
  const { out, signal } = runs[0]
  for (let n = 0; n < 5; n++) {
    advance(20 * minute)
    out.delta('chunk', '进展' + n)
  }
  out.step('tool', { name: '文件变更' })
  advance(20 * minute + 1)
  assert.equal(signal.aborted, false)
  assert.deepEqual(detail().deadline, { idleMs: 10 * minute - 1 })
  out.activity!()
  advance(30 * minute - 1)
  assert.equal(signal.aborted, false)
  advance(1)
  await tick()
  assert.ok(signal.aborted)
  assert.match(detail().messages.at(-1)!.text, /连续 30 分钟/)
  assert.equal(detail().messages.find((m) => m.step)?.step?.status, 'interrupted')
})

test('审批仍为两分钟，网页审批和新答复刷新空闲计时，完成后回收时钟', async (t) => {
  const { send, runs, advance, detail } = fixture(t, 'opencode')
  await send()
  const { out, signal, end } = runs[0]
  advance(29 * minute)
  const decisions: boolean[] = []
  out.ask('approve', 'Edit', {}, (allow) => decisions.push(allow))
  advance(2 * minute - 1)
  assert.equal(detail().approvals.length, 1)
  advance(1)
  assert.deepEqual(decisions, [false])
  assert.equal(signal.aborted, false)
  out.finish('answer', '结束')
  end()
  await tick()
  advance(180 * minute)
  assert.equal(signal.aborted, false)
  assert.equal(detail().session.thinking, false)
})

test('飞书编程话题按有效进展续期，心跳和计量不续期，超时后暂停队列', async (t) => {
  const { send, runs, detail, advance } = fixture(t)
  await send('feishu')
  await send()
  const { out, signal } = runs[0]
  advance(29 * minute)
  out.delta('response', '新的进展')
  advance(29 * minute)
  assert.equal(signal.aborted, false)
  out.usage({ input: 123 })
  out.phase?.('waiting')
  advance(minute)
  await tick()
  assert.equal(signal.aborted, true)
  assert.match(detail().messages.at(-1)!.text, /连续 30 分钟/)
  assert.ok(detail().queue?.paused)
  assert.equal(runs.length, 1)
})
test('飞书编程话题持续执行工具超过两小时，正常完成且只执行一次', async (t) => {
  const { send, runs, detail, advance } = fixture(t)
  await send('feishu')
  const { out, signal, end } = runs[0]
  for (let i = 0; i < 8; i++) {
    advance(20 * minute)
    assert.equal(signal.aborted, false)
    out.step('read', { name: 'Read', output: String(i) })
  }
  assert.deepEqual(detail().deadline, { idleMs: 30 * minute })
  out.step('read', { status: 'completed' })
  out.finish('answer', '完成')
  end()
  await tick()
  advance(31 * minute)
  assert.equal(signal.aborted, false)
  assert.equal(detail().deadline, undefined)
  assert.equal(detail().messages.at(-1)!.text, '完成')
  assert.equal(runs.length, 1)
})

test('定时编程可持续超过两小时，仅在最后进展满 30 分钟时停止，未启动第二次', async (t) => {
  const { store, runtime, id, runs, detail, advance } = fixture(t)
  const quote = '每天上午 10 点帮我检查最新提交'
  const tool = runtime.schedules.agent(
    id,
    scheduleBinding(detail().session),
    key(),
    quote,
    'Asia/Shanghai',
    () => {},
  )
  assert.ok(!tool.call({ action: 'create', text: '检查最新提交', cron: '0 10 * * *', quote }).error)
  store.db.prepare("UPDATE runtime_schedules SET json=json_set(json,'$.next',?)").run(Date.now() - 1)
  await runtime.schedules.tick()
  assert.equal(runs.length, 1)
  const { out, signal } = runs[0]
  advance(29 * minute)
  out.delta('progress', '在继续')
  assert.equal(signal.aborted, false)
  advance(29 * minute)
  out.step('read', { name: 'Read', status: 'running' })
  advance(29 * minute)
  out.step('read', { status: 'completed', output: 'ok' })
  advance(29 * minute)
  out.activity!()
  advance(29 * minute)
  out.usage({ input: 50, output: 10 })
  out.phase?.('retrying')
  out.delta('empty', ' ')
  assert.deepEqual(detail().deadline, { idleMs: minute })
  assert.equal(signal.aborted, false)
  advance(minute - 1)
  assert.equal(signal.aborted, false)
  advance(1)
  await tick()
  assert.equal(signal.aborted, true)
  assert.match(detail().messages.at(-1)!.text, /连续 30 分钟/)
  assert.equal(runs.length, 1)
})

test('旧版执行超时也提供核对提示，打开详情不重试', async (t) => {
  const { send, runs, detail } = fixture(t)
  await send()
  runs[0].end('执行超时，已停止本轮任务')
  await tick()
  assert.equal(detail().interrupted, true)
  assert.equal(runs.length, 1)
})

test('审批比无进展时限长也可等待，多项审批全部结束才恢复计时，修改不影响在途请求', async (t) => {
  const { store, send, runs, advance, detail } = fixture(t)
  const owner = store.accounts.get('admin')!
  store.accounts.put({
    ...owner,
    timeouts: { ...store.timeouts, approvalMinutes: 41, codingIdleMinutes: 31 },
  })
  await send()
  const { out, signal } = runs[0]
  const decisions: boolean[] = []
  out.ask('first', 'Bash', {}, (ok) => decisions.push(ok))
  advance(45000)
  out.ask('second', 'Edit', {}, (ok) => decisions.push(ok))
  assert.match(detail().approvals[0].hint!, /41 分钟/)
  store.accounts.put(owner)
  advance(41 * minute - 45000)
  assert.deepEqual(decisions, [false])
  assert.equal(detail().deadline, undefined)
  assert.equal(signal.aborted, false)
  advance(45000)
  assert.deepEqual(decisions, [false, false])
  assert.deepEqual(detail().deadline, { idleMs: 31 * minute })
  advance(31 * minute)
  await tick()
  assert.ok(signal.aborted)
  assert.match(detail().messages.at(-1)!.text, /连续 31 分钟/)
})

test('任务中心提前一次提示无进展，真实进展清除提示，审批不触发，过期留下中断证据', async (t) => {
  const { appFor } = await import('../server/app.ts')
  const { Hub } = await import('../server/hub.ts')
  const { runtime, id, store, runs, send, advance } = fixture(t)
  const app = appFor(new Hub(store), { runtime })
  const cookies = { egri_native: store.ticket('admin') }
  const read = async (path = 'task-notices') =>
    (await app.inject({ url: '/api/' + path, cookies })).json().items
  try {
    await send()
    const out = runs[0].out
    advance(20 * minute - 1)
    assert.deepEqual(await read(), [])
    advance(1)
    const [first] = await read()
    assert.match(first.label, /没有新进展/)
    assert.equal((await read('tasks'))[0].pulse.warning.expires, Date.now() + 10 * minute)
    out.usage({ input: 12, output: 4 })
    out.phase?.('retrying')
    advance(minute)
    assert.equal((await read())[0].id, first.id)
    assert.equal((await read('tasks'))[0].pulse.tokens, 16)
    out.activity!()
    assert.deepEqual(await read(), [])
    advance(20 * minute)
    assert.notEqual((await read())[0].id, first.id)
    out.ask('req', 'Bash', { command: 'ls' }, () => {})
    assert.deepEqual(
      (await read()).map((i: { label: string }) => i.label),
      ['需要你审批'],
    )
    runtime.request({ op: 'decide', id, request: runtime.approvals(id)[0].id, allow: true })
    assert.deepEqual(await read(), [])
    advance(30 * minute)
    await tick()
    const [row] = await read('tasks')
    assert.equal(row.issue, '无进展超时')
    assert.ok(row.recovery)
    assert.equal((await read()).length, 1)
    assert.equal(runs.length, 1)
  } finally {
    await app.close()
  }
})

test('静默后台任务不会触发无进展提醒或终止，最后一个后台任务和审批均结束才重新计时', async (t) => {
  const { runs, send, advance, detail, runtime, id } = fixture(t)
  await send()
  const { out, signal } = runs[0]
  const pulse = () => runtime.taskPulse(id, detail().session.runningTurn!)
  advance(21 * minute)
  assert.ok(pulse()?.warning)
  out.background!(2)
  assert.equal(pulse()?.warning, undefined)
  assert.equal(pulse()?.background, 2)
  assert.equal(detail().deadline, undefined)
  advance(6 * 60 * minute)
  assert.ok(!signal.aborted)
  assert.equal(runtime.activeCounts().background, 2)
  out.background!(1)
  advance(31 * minute)
  assert.equal(detail().deadline, undefined)
  out.ask('first', 'Bash', {}, () => {})
  out.withdraw('first')
  assert.equal(detail().deadline, undefined)
  out.ask('last', 'Bash', {}, () => {})
  out.background!(0)
  assert.equal(detail().deadline, undefined)
  out.withdraw('last')
  assert.deepEqual(detail().deadline, { idleMs: 30 * minute })
  advance(30 * minute - 1)
  assert.ok(!signal.aborted)
  advance(1)
  await tick()
  assert.ok(signal.aborted)
  assert.deepEqual(runtime.activeCounts(), { running: 0, background: 0 })
})

test('后台静默期间保留队列、停止入口和独立审批时限', async (t) => {
  const { runs, send, advance, detail, store, runtime, id } = fixture(t)
  await send()
  await send()
  const { out, signal } = runs[0]
  const responses: boolean[] = []
  out.background!(1)
  out.ask('a', 'Bash', {}, (allowed) => responses.push(allowed))
  advance((store.timeouts.approvalMinutes + 90) * minute)
  assert.deepEqual(responses, [false])
  assert.equal(detail().deadline, undefined)
  assert.ok(!signal.aborted)
  assert.equal(runs.length, 1)
  assert.equal(detail().queue?.items.length, 1)
  await runtime.request({ op: 'action', action: 'abort', id })
  await tick()
  assert.ok(signal.aborted)
  assert.equal(runs.length, 1)
  assert.equal(runtime.activeCounts().background, 0)
})

test('后台命令输出仅授权工作台可查，重复校验访问权，跨任务或来自平台的请求被拒绝', async (t) => {
  const { runtime, id, runs, send } = fixture(t)
  await send()
  const task = crypto.randomUUID()
  let reads = 0,
    auth = 0
  runs[0].out.background!(1, [
    {
      id: task,
      since: Date.now(),
      kind: '命令',
      background: true,
      read: async () => {
        reads++
        return { output: 'example', bytes: 7, truncated: false }
      },
    },
  ])
  const req = { op: 'taskTail', id, task }
  assert.throws(() => runtime.request(req, undefined, 'feishu'), /仅限本机/)
  await assert.rejects(async () => runtime.request({ ...req, task: crypto.randomUUID() }), /已结束/)
  assert.equal(reads, 0)
  await assert.rejects(
    async () =>
      runtime.request(req, () => {
        if (++auth === 2) throw Error('revoked')
      }),
    /revoked/,
  )
  assert.equal(reads, 1)
  assert.deepEqual(await runtime.request(req), { output: 'example', bytes: 7, truncated: false })
  runs[0].out.background!(0)
  runs[0].end()
  await tick()
  assert.throws(() => runtime.request(req), /已结束/)
})

test('a pending user question is not a silent CLI, including overlapping native work', async (t) => {
  const { send, runs, advance, detail, runtime, id } = fixture(t)
  await send()
  const { out, signal, end } = runs[0]
  out.background!(1)
  out.question!(
    'q',
    'AskUserQuestion',
    [{ header: 'Choice', question: 'Which?', options: [], multiSelect: false, custom: true }],
    () => {},
  )
  out.background!(0)
  advance(190 * minute)
  assert.equal(signal.aborted, false)
  assert.equal(detail().deadline, undefined)
  await runtime.request({ op: 'answer', id, request: detail().approvals[0].id, answers: null })
  assert.equal(detail().deadline?.idleMs, 30 * minute)
  out.question!('q2', 'AskUserQuestion', [], () => {})
  advance(90 * minute)
  out.withdraw!('q2')
  assert.equal(detail().deadline?.idleMs, 30 * minute)
  end()
  await tick()
})
test('an executor exiting with live background jobs cannot settle success or drain the queue', async (t) => {
  const { send, runs, detail, runtime, id, store } = fixture(t, 'codex')
  await send()
  await send()
  const { out, end } = runs[0]
  out.background!(3)
  out.background!(2)
  out.finish('primary', 'Primary finished')
  const turn = detail().session.runningTurn!
  const point = store.db
    .prepare("SELECT json_extract(json,'$.checkpoint.background') n FROM runtime_sessions WHERE id=?")
    .get(id)
  assert.equal(point?.n, 2)
  end()
  await tick()
  assert.equal(detail().outcome?.background, 2)
  assert.equal(runtime.taskRecovery(id, turn)?.background, 2)
  assert.ok(detail().queue?.paused)
  assert.equal(runs.length, 1)
  assert.equal(store.db.prepare('SELECT state FROM calls WHERE job=?').get(turn)?.state, 'failed')
})

for (const [agent, key] of [
  ['claude', 'claudeBashMinutes'],
  ['codex', 'codexPollMinutes'],
  ['opencode', 'opencodeMcpMinutes'],
] as const) {
  test(agent + ' snapshots CLI settings each turn without changing pending approvals', async (t) => {
    const { send, store, runs, advance } = fixture(t, agent)
    const set = (minutes: number) =>
      store.accounts.put({
        ...store.accounts.get('admin')!,
        timeouts: { ...store.timeouts, [key]: minutes },
      })
    set(34)
    await send()
    assert.equal(runs[0].timing?.[key], 34)
    const decisions: boolean[] = []
    runs[0].out.ask('sample', 'Edit', {}, (allow) => decisions.push(allow))
    set(36)
    advance(2 * minute - 1)
    assert.equal(runs[0].timing?.[key], 34)
    assert.deepEqual(decisions, [])
    advance(1)
    assert.deepEqual(decisions, [false])
    runs[0].out.finish('a', 'done')
    runs[0].end()
    await tick()
    await send()
    assert.equal(runs[1].timing?.[key], 36)
    runs[1].out.finish('answer', 'done')
    runs[1].end()
    await tick()
    set(0)
    await send()
    assert.equal(runs[2].timing, undefined)
    runs[2].end()
  })
}
