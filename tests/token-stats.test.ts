import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Store, secret } from '../server/store.ts'
import { Hub } from '../server/hub.ts'
import { appFor } from '../server/app.ts'
import { tokenReport, tokenQuery } from '../server/usage/report.ts'
import { hit, value } from '../src/usage/metrics.ts'
const now = new Date(2026, 0, 4, 12, 30)
const at = (offset: number, hour = 9) => +new Date(2026, 0, 4 + offset, hour)
function fixture() {
  const store = new Store(':memory:', secret())
  const insert = store.db
    .prepare(`INSERT INTO calls (id,job,session,scope,source,agent,model,started,state,input,output,cached,written,usd)
    VALUES(?, 'hidden-job','hidden-session',?,?,?,?,?,?,?,?,?,?,999)`)
  let n = 0
  function add(
    time: number,
    input: number | null,
    output: number | null,
    read: number | null,
    write: number | null,
    dev = true,
    state = 'done',
  ) {
    insert.run(
      String(++n),
      dev ? 'dev' : 'hidden-bot',
      dev ? '网页开发' : '群内提问',
      dev ? 'claude' : 'personal',
      dev ? 'modelA' : 'modelB',
      time,
      state,
      input,
      output,
      read,
      write,
    )
  }
  const report = (range = 'today', scope = 'all') =>
    tokenReport(store.db, tokenQuery.parse({ range, scope }), now)
  return { store, add, report }
}
test('总量只使用调用台账，一次计入缓存，缺少报告不按零计算，三种拆分结果一致', (t) => {
  const { store, add, report } = fixture()
  t.after(() => store.db.close())
  add(at(0), 100, 8, 80, 10)
  add(at(0), 50, 4, 0, null, false, 'failed')
  add(at(0, 11), 200, 10, null, null, false)
  add(at(0, 11), null, 10, null, null, false)
  add(at(0), null, null, null, null, true, 'running')
  const r = report()
  assert.equal(r.labels.length, 24)
  assert.deepEqual(r.total, {
    calls: 5,
    measured: 3,
    input: 350,
    output: 22,
    cached: 80,
    written: 10,
    cacheInput: 150,
    cacheSamples: 2,
    writeSamples: 1,
  })
  assert.equal(hit(r.total), 80 / 150)
  for (const rows of Object.values(r.groups)) {
    assert.equal(
      rows.reduce((s, r) => s + value(r.total)!, 0),
      372,
    )
    assert.equal(
      rows.reduce((s, r) => s + (value(r.points[9]) ?? 0), 0),
      162,
    )
  }
  assert.equal(value(report('today', 'dev').total), 108)
  const bots = report('today', 'bots')
  assert.equal(value(bots.total), 264)
  assert.equal(value(bots.total, 'cached'), 0)
  assert.equal(value(bots.total, 'written'), null)
  assert.deepEqual({ ...r.calendar.at(-1) }, { day: '2026-01-04', tokens: 372, missing: 2 })
  assert.doesNotMatch(JSON.stringify(r), /hidden-|cost|usd|999/)
})
test('按本机日历跨年并覆盖全部记录，热力图按周一开始，不受 100 条明细上限影响', (t) => {
  const { store, add, report } = fixture()
  t.after(() => store.db.close())
  add(at(-400), 400, 20, 200, null)
  add(at(-30), 10, 11, 20, 0)
  add(at(-7), 11, 11, null, null)
  add(at(-6), 12, 11, 0, 0)
  add(at(-1, 23), 14, 4, 10, 3)
  add(at(-1, 0), null, null, null, null)
  for (let i = 0; i < 121; i++) add(at(0, 0), 5, 5, 0, null, false)
  assert.equal(report().total.calls, 121)
  assert.equal(report('yesterday').total.calls, 2)
  assert.equal(value(report('2026-01-03').total), 18)
  assert.equal(report('7d').start, '2025-12-29')
  assert.equal(report('7d').total.calls, 124)
  assert.equal(report('30d').total.calls, 125)
  assert.equal(report('month').labels.length, 4)
  const full = report('all')
  assert.equal(full.total.calls, 127)
  assert.equal(full.labels.at(-1), '2026-01')
  assert.equal(full.calendar.length, 371)
  assert.equal(full.calendar.at(-1)?.tokens, 1210)
  assert.equal(full.calendar[0].day, '2024-12-30')
  assert.equal(value(report('2025-01-01').total), null)
  assert.equal(hit(report('2025-12-05').total), null)
})
test('统计接口仅工作台所有者可用，拒绝无效范围，响应不包含消息及会话标识', async (t) => {
  const { store } = fixture()
  const app = appFor(new Hub(store))
  t.after(async () => {
    await app.close()
    store.db.close()
  })
  store.accounts.put({ ...store.accounts.get('admin')!, id: 'second', digest: 'second' })
  const get = (suffix = '', user = 'admin') =>
    app.inject({ url: '/api/usage' + suffix, cookies: { egri: store.ticket(user) } })
  assert.equal((await app.inject({ url: '/api/usage' })).statusCode, 401)
  assert.equal((await get('', 'second')).statusCode, 403)
  for (const q of ['?range=2026-02-30', '?scope=other', '?session=bad', '?range=7d&scope=dev&extra=x'])
    assert.equal((await get(q)).statusCode, 400)
  const r = await get()
  assert.equal(r.statusCode, 200)
  assert.equal(r.headers['cache-control'], 'no-store')
  assert.equal(r.json().total.measured, 0)
  assert.equal(r.json().calendar.at(-1).tokens, 0)
})
