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
    const native = (cookies: Record<string, string>) =>
      app.inject({ method: 'POST', url: '/api/runtime', cookies, payload: { op: 'nativeTimeouts' } })
    assert.equal((await native(secondary)).statusCode, 403)
    assert.equal((await native({})).statusCode, 401)
    assert.throws(() => runtime.request({ op: 'nativeTimeouts' }, undefined, 'feishu'), /仅限本机/)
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
    hub.personal = async () => assert.fail('no model calls expected')
    const bot = hub.saveBot(owner, {
      id: '',
      backend: 'personal',
      name: 'legacy',
      users: [],
      prompt: '',
      skills: [],
      rules: [],
      enabled: true,
    })
    store.bots.put({
      ...store.bots.get(bot.id)!,
      assistantLimits: {
        idleMinutes: 45,
        bashSeconds: 7,
        historyMessages: 3,
        historyChars: 2222,
        toolChars: 1500,
      },
    })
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
    assert.deepEqual(reopened.bots.all().find((b) => b.name === 'legacy')?.assistantLimits, {
      idleMinutes: 45,
      bashSeconds: 1800,
      historyMessages: 3,
      historyChars: 2222,
      toolChars: 1500,
    })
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

test('旧版执行时限只提高到无进展下限，保留较长设置和独立授权', (t) => {
  const store = new Store(':memory:', secret())
  t.after(() => store.db.close())
  const settings = {
    ...timeoutDefaults,
    codingIdleMinutes: 1,
    workerMaxMinutes: 11,
    teamIdleMinutes: 44,
    approvalMinutes: 7,
    requestSeconds: 19,
  }
  store.accounts.put({ ...store.accounts.get('admin')!, timeouts: settings })
  assert.deepEqual(store.timeouts, { ...timeoutDefaults, teamIdleMinutes: 44, approvalMinutes: 7 })
})

test('执行端拒绝短于 30 分钟的时限，进展续时且没有总时长限制', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const events: string[] = []
  const coding = executionDeadline('interactive', () => events.push('coding'), undefined, {
    codingIdleMinutes: 1,
  })
  executionDeadline('idleOnly', () => events.push('chat'), { idleMinutes: 3 })
  t.mock.timers.tick(29 * 60000)
  coding.progress()
  assert.deepEqual(events, [])
  t.mock.timers.tick(60000)
  assert.deepEqual(events, ['chat'])
  t.mock.timers.tick(29 * 60000 - 1)
  assert.deepEqual(events, ['chat'])
  t.mock.timers.tick(1)
  assert.deepEqual(events, ['chat', 'coding'])
})

test('native limits expose only user durations, without provider names, paths or secrets', async () => {
  const { nativeTimeouts } = await import('../server/runtime/native-timeouts.ts')
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const home = mkdtempSync(join(tmpdir(), 'egri-limits-'))
  try {
    for (const sub of ['.claude', '.codex', '.config/opencode'])
      mkdirSync(join(home, sub), { recursive: true })
    writeFileSync(
      join(home, '.claude/settings.json'),
      JSON.stringify({
        env: { API_TIMEOUT_MS: '3000000', SECRET_SAMPLE: 123, BASH_MAX_TIMEOUT_MS: 'invalid' },
      }),
    )
    writeFileSync(
      join(home, '.codex/config.toml'),
      '[model_providers.fixture]\nstream_idle_timeout_ms = 270_000\n[mcp_servers.other]\ntool_timeout_sec = 61\n',
    )
    writeFileSync(
      join(home, '.config/opencode/opencode.json'),
      JSON.stringify({
        provider: { fixture: { settings: { headerTimeout: false, chunkTimeout: 42000, credential: 123 } } },
      }),
    )
    assert.deepEqual(await nativeTimeouts(home, {}), {
      claude: { API_TIMEOUT_MS: [3000000] },
      codex: { stream_idle_timeout_ms: [270000], tool_timeout_sec: [61000] },
      opencode: { headerTimeout: [0], chunkTimeout: [42000] },
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
