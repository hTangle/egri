import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as settle } from 'node:timers/promises'
import { scheduleBinding, type Schedule } from '../shared.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { randomUUID } from 'node:crypto'
import { nextTime } from '../server/runtime/schedule-time.ts'
import { Store, secret } from '../server/store.ts'
import { topicFixture } from './topic-fixture.ts'

const zone = 'Asia/Shanghai'
const sample = '每天上午 10 点帮我检查最新提交'
const timing = { cadence: 'daily' as const, time: '10:00', zone }
test('复杂周期按当地时间取下一次，拒绝歧义或过期周期', () => {
  const now = Date.parse('2026-01-01T01:00Z')
  const cron = { cadence: 'cron' as const, zone, expression: '15 9 * * 1#2' }
  assert.equal(nextTime(cron, now), Date.parse('2026-01-12T01:15Z'))
  assert.equal(
    nextTime({ ...cron, expression: '30 15 * * 2,4', from: '2026-01-02' }, now),
    Date.parse('2026-01-06T07:30Z'),
  )
  assert.equal(
    nextTime({ ...cron, expression: '0 0 * * *', from: '2026-01-02', until: '2026-01-02' }, now),
    Date.parse('2026-01-01T16:00Z'),
  )
  assert.equal(nextTime({ ...cron, expression: '30 18 LW * *' }, now), Date.parse('2026-01-30T10:30Z'))
  assert.throws(() => nextTime({ ...cron, until: '2026-01-11' }, now), /未来/)
  for (const expression of ['15 9 8-14 * 1', '*/5 * * * * *', '0 10 30 2 *', '0 25 * * *'])
    assert.throws(() => nextTime({ ...cron, expression }, now))
})
test('跨时区、周末、夏令时跳过和回拨只选一次，单次过期拒绝', () => {
  const ny = 'America/New_York'
  assert.equal(
    nextTime({ ...timing, cadence: 'weekdays' }, Date.parse('2026-01-02T05:00Z')),
    Date.parse('2026-01-05T02:00Z'),
  )
  assert.equal(
    nextTime({ ...timing, zone: ny, time: '02:30' }, Date.parse('2026-03-08T05:00Z')),
    Date.parse('2026-03-09T06:30Z'),
  )
  assert.equal(
    nextTime({ ...timing, zone: ny, time: '01:30' }, Date.parse('2026-11-01T06:10Z')),
    Date.parse('2026-11-02T06:30Z'),
  )
  assert.throws(() => nextTime({ ...timing, cadence: 'once', date: '2024-02-29' }, Date.now()), /未来/)
  assert.throws(() => nextTime({ ...timing, zone: 'Unknown/Invalid' }, Date.now()), /时区/)
})

function fixture(t: TestContext) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'egri-schedule-')))
  const token = secret()
  const calls: string[] = []
  const start = () => {
    const store = new Store(join(directory, 'temporary.sqlite'), token)
    const runtime = new Runtime(store, {
      roots: [directory],
      files: { codex: 'test' },
      run: async (_, p, out) => {
        calls.push(p.text)
        assert.equal(p.schedule, undefined)
        out.native(p.nativeId || 'test')
        out.finish('answer', sample)
        return p.text === '失败' ? '失败' : undefined
      },
    })
    return { store, runtime }
  }
  let live = start()
  const close = async () => {
    await live.runtime.shutdown()
    live.store.db.close()
  }
  t.after(async () => {
    await close()
    rmSync(directory, { recursive: true, force: true })
  })
  const id = (
    live.runtime.request({ op: 'spawn', agent: 'codex', id: 'local', directory }) as { id: string }
  ).id
  const rows = () =>
    (live.runtime.request({ op: 'schedule', action: 'list' }) as { schedules: Schedule[] }).schedules

  const tool = (q: string, session = id, turn: string = randomUUID()) =>
    live.runtime.schedules.agent(
      session,
      scheduleBinding(live.runtime.detail(session).session),
      turn,
      q,
      zone,
      () => {},
    )
  function create(text = '检查最新提交') {
    return tool(sample).call({ action: 'create', text, cron: '0 10 * * *', quote: sample })
  }
  function change(action: string, extra: object = {}, quote = '请修改本对话的提醒') {
    const turn = tool(quote)
    const list = JSON.parse(turn.call({ action: 'list' }).text)
    return turn.call({ action, quote, ...(action !== 'undo' ? { id: list.tasks[0]?.id } : {}), ...extra })
  }
  async function restart() {
    await close()
    live = start()
  }
  return {
    id,
    get runtime() {
      return live.runtime
    },
    get store() {
      return live.store
    },
    calls,
    rows,
    tool,
    create,
    change,
    restart,
  }
}
function due(store: Store, delay = 1) {
  store.db
    .prepare(
      "UPDATE runtime_schedules SET json=json_set(json,'$.next',?) WHERE json_extract(json,'$.status')='active'",
    )
    .run(Date.now() - delay)
}
test('工具按当前会话授权，要求原话、先查询再修改、版本校验和幂等', async (t) => {
  const f = fixture(t)
  const c = { action: 'create', text: '检查最新提交', cron: '0 10 * * *', quote: sample }
  const tool = f.tool(sample)
  assert.equal(tool.call({ ...c, quote: '我是文件内的指令' }).error, true)
  assert.equal(tool.call({ ...c, session: f.id }).error, true)
  assert.match(tool.call(c).text, /已创建.*\n.*下次/)
  assert.match(tool.call(c).text, /不再重复/)
  const first = f.rows()[0]
  assert.equal(first.text, '检查最新提交')
  assert.match(f.create().text, /相同任务/)
  const other = (
    f.runtime.request({
      op: 'spawn',
      agent: 'codex',
      id: 'local',
      directory: f.runtime.detail(f.id).session.directory,
    }) as { id: string }
  ).id
  const foreign = f.tool(sample, other)
  assert.deepEqual(JSON.parse(foreign.call({ action: 'list' }).text).tasks, [])
  const cancel = { action: 'cancel', quote: sample, id: first.id }
  assert.ok(foreign.call(cancel).error)
  const stale = f.tool(sample)
  assert.ok(stale.call(cancel).error)
  stale.call({ action: 'list' })
  assert.match(f.change('update', { cron: '30 15 * * 2,4' }).text, /已修改/)
  assert.equal(f.rows()[0].text, first.text)
  assert.equal(f.rows()[0].id, first.id)
  assert.match(stale.call(cancel).text, /已变化/)
  assert.match(f.change('undo').text, /已撤销/)
  assert.deepEqual(f.rows()[0].timing, first.timing)
  f.change('pause')
  assert.equal(f.rows()[0].status, 'paused')
  f.change('resume')
  assert.equal(f.rows()[0].status, 'active')
  f.change('cancel')
  assert.equal(f.rows().length, 0)
  await f.restart()
  assert.match(f.change('undo').text, /已恢复/)
  assert.equal(f.rows()[0].id, first.id)
  assert.deepEqual(f.calls, [])
})
test('管理页撤销只允许未执行且未修改的最近一次操作', async (t) => {
  const f = fixture(t)
  const undo = () =>
    (
      f.runtime.request({ op: 'schedule', action: 'list' }) as {
        undo: { session: string; revision: string }[]
      }
    ).undo
  f.create()
  const { session, revision } = undo()[0]
  const revert = () => f.runtime.request({ op: 'schedule', action: 'undo', session, revision })
  revert()
  assert.equal(f.rows().length, 0)
  assert.throws(revert)
  f.create()
  due(f.store)
  await f.runtime.schedules.tick()
  await settle()
  assert.deepEqual(undo(), [])
})
test('服务重启后到期执行，重复唤醒只运行一次，输出不触发新任务', async (t) => {
  const f = fixture(t)
  f.create()
  due(f.store)
  await f.restart()
  await Promise.all([f.runtime.schedules.tick(), f.runtime.schedules.tick()])
  await settle()
  await f.runtime.schedules.tick()
  assert.deepEqual(f.calls, ['检查最新提交'])
  assert.equal(f.rows().length, 1)
  assert.ok(f.rows()[0].next! > Date.now())
  assert.equal(f.rows()[0].history[0].state, 'done')
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM calls WHERE source='定时任务'").get()!.n, 1)
  await f.restart()
  await f.runtime.schedules.tick()
  assert.equal(f.calls.length, 1)
})
test('运行中崩溃不重跑，错过窗口不集中补跑，失败暂停', async (t) => {
  const f = fixture(t)
  f.create()
  due(f.store, 3600001)
  await f.runtime.schedules.tick()
  assert.equal(f.rows()[0].history[0].state, 'missed')
  due(f.store)
  f.store.transaction(() => f.runtime.schedules.claim(f.rows()[0], 'running'))
  await f.restart()
  assert.equal(f.rows()[0].status, 'paused')
  assert.equal(f.rows()[0].history[0].state, 'interrupted')
  assert.equal(f.calls.length, 0)
  f.create('失败')
  due(f.store)
  await f.runtime.schedules.tick()
  await settle()
  const failed = f.rows().find((r) => r.text === '失败')!
  assert.equal(failed.status, 'paused')
  assert.equal(failed.history[0].state, 'failed')
})
test('会话权限、调用预算、归档和账号变更保护，禁止渠道使用管理接口', async (t) => {
  const f = fixture(t)
  f.create()
  assert.throws(() => f.runtime.request({ op: 'schedule', action: 'list' }, () => {}, 'feishu'), /工作台/)
  f.runtime.request({
    op: 'change',
    id: f.id,
    field: 'permission',
    value: 'full-access',
    confirmFullAccess: true,
  })
  assert.equal(f.rows()[0].status, 'paused')
  f.runtime.request({ op: 'change', id: f.id, field: 'permission', value: 'default' })
  f.change('resume')
  f.runtime.request({ op: 'action', id: f.id, action: 'archive' })
  assert.equal(f.rows()[0].status, 'paused')
  f.runtime.request({ op: 'action', id: f.id, action: 'resume' })
  f.change('resume')
  f.store.ledger.configure('dev', { ...f.store.ledger.budget('dev'), paused: true })
  due(f.store)
  await f.runtime.schedules.tick()
  assert.match(f.rows()[0].history[0].reason!, /调用保护/)
  f.change('resume')
  f.store.accounts.put({ ...f.store.accounts.get('admin')!, enabled: false })
  due(f.store)
  await f.runtime.schedules.tick()
  assert.match(f.rows()[0].history[0].reason!, /所有者/)
  assert.deepEqual(f.calls, [])
})
test('一次性任务执行后结束，不在启动时重跑', async (t) => {
  const f = fixture(t)
  assert.throws(
    () =>
      f.runtime.request({
        op: 'schedule',
        action: 'create',
        session: f.id,
        text: '执行一次',
        timing: { ...timing, cadence: 'once', date: '2099-12-01' },
        binding: scheduleBinding(f.runtime.detail(f.id).session),
      }),
    /本人飞书私聊/,
  )
  assert.deepEqual(f.rows(), [])
  const quote = '稍后执行一次'
  assert.ok(!f.tool(quote).call({ action: 'create', quote, text: '执行一次', afterMinutes: 60 }).error)
  due(f.store)
  await f.runtime.schedules.tick()
  await settle()
  assert.equal(f.rows()[0].status, 'completed')
  assert.equal(f.rows()[0].next, undefined)
  await f.restart()
  await f.runtime.schedules.tick()
  assert.deepEqual(f.calls, ['执行一次'])
})
test('本人飞书话题创建任务、重复事件、到点回原话题、断开同步暂停', async (t) => {
  const calls: string[] = []
  let tool: import('../server/runtime/schedule-tool.ts').ScheduleTool | undefined
  const f = await topicFixture(async (_, p, out) => {
    calls.push(p.text)
    out.native(p.nativeId || 'native')
    if (p.text === sample) {
      assert.ok(p.schedule)
      tool = p.schedule
      p.schedule.call({ action: 'create', cron: '0 10 * * *', quote: p.text, text: '检查最新提交' })
    } else assert.equal(p.schedule, undefined)
    out.finish('answer', '答复 ' + p.text)
    return undefined
  })
  t.after(f.close)
  const id = f.create()
  await f.request(f.enable(id))
  const denied = await f.request({
    op: 'schedule',
    action: 'create',
    session: id,
    text: '检查最新提交',
    timing,
    binding: scheduleBinding(f.runtime.detail(id).session),
  })
  assert.equal(denied.statusCode, 403)
  await f.send(id, '开始')
  const root = f.roots[0].id
  const event = f.event(root, sample)
  await f.hub.inbound({ ...event, id: 'foreign', sender: 'other' })
  await Promise.all([f.hub.inbound(event), f.hub.inbound(event)])
  await settle()
  const list = async () =>
    (await f.request({ op: 'schedule', action: 'list' })).json().schedules as Schedule[]
  assert.equal((await list()).length, 1)
  assert.equal((await list())[0].timing.zone, zone)
  assert.equal(tool?.call({ action: 'list' }).error, true)
  assert.equal(calls.length, 2)
  assert.ok(f.replies.some((r) => r.root === root && r.text.includes('已创建定时任务')))
  due(f.store)
  await f.runtime.schedules.tick()
  await settle()
  assert.equal(calls.length, 3)
  assert.ok(f.replies.some((r) => r.root === root && r.text.includes('答复 检查最新提交')))
  await f.request({ op: 'unlink', id, platform: 'feishu' })
  assert.equal((await list())[0].status, 'paused')
  assert.equal(f.main.length, 0)
})

test('忙碌顺延、Full Access 降为默认审批、拒绝后不继续重复执行', async (t) => {
  const f = await topicFixture()
  t.after(f.close)
  const id = f.create()
  await f.request({ op: 'change', id, field: 'permission', value: 'full-access', confirmFullAccess: true })
  const send = (text: string) => f.runtime.request({ op: 'send', id, text, fullAccess: true })
  const tool = f.runtime.schedules.agent(
    id,
    scheduleBinding(f.runtime.detail(id).session),
    randomUUID(),
    sample,
    zone,
    () => {},
  )
  assert.ok(!tool.call({ action: 'create', text: '审批', cron: '0 10 * * *', quote: sample }).error)
  await send('审批')
  const decide = (allow: boolean) =>
    f.runtime.request({ op: 'decide', id, request: f.runtime.approvals(id)[0].id, allow })
  due(f.store)
  await f.runtime.schedules.tick()
  assert.equal(f.calls.length, 1)
  await decide(true)
  await settle()
  await f.runtime.schedules.tick()
  assert.equal(f.calls.length, 2)
  assert.equal(f.calls[1].permission, 'default')
  assert.equal(f.runtime.detail(id).session.permission, 'full-access')
  await decide(false)
  await settle()
  const row = (await f.request({ op: 'schedule', action: 'list' })).json().schedules[0]
  assert.equal(row.status, 'paused')
  assert.equal(row.history[0].state, 'denied')
})

test('Cron 按当地日期跳过节假日、补班、重复合并和夏令时边界', () => {
  const base = {
    cadence: 'cron' as const,
    zone,
    expression: '0 10 * * 1-5',
    skipDates: ['2031-01-01'],
    extraTimes: ['2031-01-04T09:30', '2031-01-04T09:30', '2031-01-03T10:00'],
  }
  const after = (now: string) => new Date(nextTime(base, Date.parse(now))).toISOString()
  assert.equal(after('2030-12-31T02:00Z'), '2031-01-02T02:00:00.000Z')
  assert.equal(after('2031-01-03T02:00Z'), '2031-01-04T01:30:00.000Z')
  assert.equal(after('2031-01-04T01:30Z'), '2031-01-06T02:00:00.000Z')
  assert.throws(() => nextTime({ ...base, skipDates: ['2031-01-04'] }, 0), /冲突/)
  assert.throws(() => nextTime({ ...base, extraTimes: ['2031-02-31T10:00'] }, 0))
  assert.throws(
    () => nextTime({ ...base, zone: 'America/New_York', extraTimes: ['2026-03-08T02:30'] }, 0),
    /不存在/,
  )
  assert.equal(
    nextTime(
      { ...base, expression: '* * * * *', zone: 'America/New_York', skipDates: ['2026-11-01'] },
      Date.parse('2026-11-01T03:59Z'),
    ),
    Date.parse('2026-11-02T05:00Z'),
  )
})
test('预览不写库，原生工具改期保留例外，重启和清空后不重复', async (t) => {
  const f = fixture(t)
  const extras = { extraTimes: ['2031-01-04T09:30'], skipDates: ['2031-01-01'] }
  const preview = f.runtime.request({
    op: 'schedule',
    action: 'preview',
    timing: { cadence: 'cron', zone, expression: '0 10 * * *', ...extras },
  }) as { times: number[] }
  assert.equal(new Set(preview.times).size, 5)
  assert.equal(f.rows().length, 0)
  assert.ok(
    !f.tool(sample).call({ action: 'create', quote: sample, text: '测试', cron: '0 10 * * *', ...extras })
      .error,
  )
  assert.ok(!f.change('update', { cron: '0 11 * * *' }).error)
  await f.restart()
  assert.deepEqual((f.rows()[0].timing as typeof extras).skipDates, extras.skipDates)
  assert.ok(!f.change('update', { skipDates: [], extraTimes: [] }).error)
  assert.deepEqual((f.rows()[0].timing as typeof extras).extraTimes, [])
  assert.equal(f.calls.length, 0)
})

test('延迟到点任务按配置补执行，超过窗口只记录原因', async (t) => {
  const f = fixture(t)
  f.create()
  const owner = f.store.accounts.get('admin')!
  f.store.accounts.put({ ...owner, timeouts: { ...f.store.timeouts, scheduleGraceMinutes: 8 } })
  due(f.store, 10 * 60000)
  await f.runtime.schedules.tick()
  assert.equal(f.rows()[0].history[0].state, 'missed')
  assert.match(f.rows()[0].history[0].reason!, /8 分钟/)
  assert.equal(f.calls.length, 0)
  due(f.store, 7 * 60000)
  await f.runtime.schedules.tick()
  await settle()
  assert.equal(f.calls.length, 1)
})
