import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Runtime } from '../server/runtime/manager.ts'
import { Hub } from '../server/hub.ts'
import { Store, profile, secret } from '../server/store.ts'
import { appFor } from '../server/app.ts'
import { timeoutDefaults, timeoutKeys, timeoutBounds, validTimeouts } from '../timeouts.ts'
import { terminalClock } from '../server/runtime/terminal.ts'
import { executionDeadline } from '../server/execution-deadline.ts'

test('超时设置只允许所有者更新，防止旧窗口覆盖，成员编辑和服务重启后保留', async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-timeouts-')))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  const file = join(dir, 'test.sqlite')
  const token = secret()
  const store = new Store(file, token)
  const hub = new Hub(store)
  const runtime = new Runtime(store, { roots: [dir], files: {} })
  const app = appFor(hub, { runtime })
  const next = { ...timeoutDefaults, approvalMinutes: 30, terminalMaxMinutes: 0, warmMinutes: 0 }
  try {
    const owner = profile(store.accounts.get('admin')!)
    const other = hub.saveMember(owner, {
      id: '',
      name: '其他管理员',
      role: 'admin',
      ids: {},
      enabled: true,
    })
    const cookies = { egri_native: store.ticket('admin') }
    const secondary = { egri_native: store.ticket(other.id) }
    const post = (next: object, who: Record<string, string> = cookies) =>
      app.inject({
        method: 'POST',
        url: '/api/timeouts',
        payload: { previous: timeoutDefaults, next },
        cookies: who,
      })
    assert.deepEqual((await app.inject({ url: '/api/state', cookies })).json().timeouts, timeoutDefaults)
    assert.equal((await post(next, {})).statusCode, 401)
    assert.equal((await post(next, secondary)).statusCode, 403)
    for (const bad of [
      {},
      { ...next, extra: 1 },
      { ...next, disconnectSeconds: 64 },
      { ...next, approvalMinutes: 0 },
      { ...next, terminalMaxMinutes: '120' },
    ])
      assert.equal((await post(bad)).statusCode, 400)
    assert.equal((await post(next)).statusCode, 200)
    assert.equal((await post(timeoutDefaults)).statusCode, 409)
    assert.deepEqual((await app.inject({ url: '/api/state', cookies })).json().timeouts, next)
    assert.equal((await app.inject({ url: '/api/state', cookies: secondary })).json().timeouts, undefined)
    assert.ok(!('timeouts' in profile(store.accounts.get('admin')!)))
    hub.saveMember(owner, { ...owner, name: 'owner' })
    assert.deepEqual(store.timeouts, next)
  } finally {
    await runtime.shutdown()
    await app.close()
    store.db.close()
  }
  const reopened = new Store(file, token)
  try {
    assert.deepEqual(reopened.timeouts, next)
  } finally {
    reopened.db.close()
  }
})

test('时限上下界包含端点，仅允许整数', () => {
  for (const key of timeoutKeys) {
    const [min, max] = timeoutBounds[key]
    for (const n of [min, max]) assert.ok(validTimeouts({ ...timeoutDefaults, [key]: n }))
    for (const n of [min - 1, min + 0.5, max + 1, NaN, Infinity])
      assert.ok(!validTimeouts({ ...timeoutDefaults, [key]: n }))
  }
})

test('终端断连、输入空闲和最长授权独立生效，过期后输入无效', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const advance = (ms: number) => t.mock.timers.tick(ms)
  const lost = terminalClock(timeoutDefaults)
  advance(95000)
  assert.throws(() => lost('ping'), /连接超时/)
  const silent = terminalClock({ ...timeoutDefaults, terminalIdleMinutes: 1 })
  advance(30000)
  silent('ping')
  silent({ cols: 80, rows: 24 })
  advance(30000)
  assert.throws(() => silent({ data: 'x' }), /无输入/)
  const limited = terminalClock({ ...timeoutDefaults, terminalMaxMinutes: 2 })
  for (let i = 0; i < 3; i++) {
    advance(30000)
    limited({ data: 'x' })
  }
  advance(30000)
  assert.throws(() => limited('ping'), /授权已到期/)
  const ongoing = terminalClock({ ...timeoutDefaults, terminalMaxMinutes: 0, disconnectSeconds: 100 })
  for (let i = 0; i < 100; i++) {
    advance(96000)
    ongoing({ data: 'x' })
  }
  advance(100000)
  assert.throws(() => ongoing(), /连接超时/)
})

test('短请求采用配置总时限，个人助手无进展仍使用自己的时限', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const events: string[] = []
  const cfg = { ...timeoutDefaults, codingIdleMinutes: 1, requestSeconds: 19 }
  const short = executionDeadline('assistant', (s) => events.push(s), undefined, cfg)
  executionDeadline('idleOnly', (s) => events.push(s), { idleMinutes: 3 }, cfg)
  t.mock.timers.tick(18999)
  short.progress()
  assert.deepEqual(events, [])
  t.mock.timers.tick(1)
  assert.deepEqual(events, ['limit'])
  t.mock.timers.tick(161000 - 1)
  assert.deepEqual(events, ['limit'])
  t.mock.timers.tick(1)
  assert.deepEqual(events, ['limit', 'idle'])
})
