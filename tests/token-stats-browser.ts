import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { Store, secret } from '../server/store.ts'
import { Hub } from '../server/hub.ts'
import { appFor } from '../server/app.ts'

const store = new Store(':memory:', secret())
const app = appFor(new Hub(store))
const browser = await chromium.launch({ channel: 'chrome' })
try {
  const add = store.db.prepare(
    "INSERT INTO calls (id,scope,source,agent,model,started,state,input,output,cached,written) VALUES(?,?,?,?,?,?,'done',?,?,?,?)",
  )
  const now = new Date()
  const at = (days: number, hour: number) =>
    +new Date(now.getFullYear(), now.getMonth(), now.getDate() - days, hour)
  for (let i = 2; i < 350; i++) {
    if (i % 5 !== 0)
      add.run(
        'c' + i,
        'dev',
        '网页开发',
        'claude',
        'DeepSeek 1214',
        at(i, 12),
        ((i * 374) % 6712) * 600,
        3170,
        0,
        null,
      )
  }
  add.run('y', 'dev', '网页开发', 'claude', 'DeepSeek 1214', at(1, 23), 500, 100, 125, 5)
  add.run('missing', 'dev', '网页开发', 'claude', 'DeepSeek 1214', at(0, 7), null, null, null, null)
  for (let i = 0; i < 12; i++) {
    const x = [14, 38, 53, 30, 21, 7, 18, 46, 72, 34, 17, 3][i]
    add.run(
      'd' + i,
      'dev',
      '网页开发',
      'claude',
      'DeepSeek 1214',
      at(0, i + 8),
      x * 100000,
      x * 3000,
      x * 75000,
      x * 3000,
    )
    add.run(
      'b' + i,
      'bot-test',
      '群内提问',
      'personal',
      '本地问答模型',
      at(0, i + 8),
      (50 - i * 3) * 50000,
      12000,
      63500,
      8462,
    )
  }
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  const ctx = await browser.newContext({
    locale: 'zh-CN',
    serviceWorkers: 'block',
    viewport: { width: 1400, height: 1000 },
  })
  await ctx.addCookies([{ name: 'egri', url, value: store.ticket('admin') }])
  await ctx.route('**/*', (r) =>
    r
      .request()
      .url()
      .startsWith(url + '/')
      ? r.continue()
      : r.abort(),
  )
  const p = await ctx.newPage()
  p.setDefaultTimeout(5000)
  const errors: string[] = []
  p.on('pageerror', (e) => errors.push(e.message))
  const btn = (name: string) => p.getByRole('button', { name, exact: true })
  const trend = p.locator('.u-trends')
  await p.goto(url)
  await btn('Token 统计').click()
  await p.locator('.u-kpis').waitFor()
  assert.doesNotMatch(await p.locator('.usage-page').innerText(), /美元|估值|Gateway|费用|速度/)
  assert.equal((await p.locator('.u-heat-grid button').count()) >= 365, true)
  assert.equal(await p.locator('.u-hit button').count(), 24)
  assert.equal(await p.locator('.u-details tbody tr').count(), 2)
  const fits = async () => {
    const numbers = await p.locator('.u-kpis strong').evaluateAll((nodes) =>
      nodes.map((n) => {
        const style = getComputedStyle(n)
        return [
          style.fontFamily === getComputedStyle(document.body).fontFamily,
          style.fontSize,
          style.fontWeight,
        ]
      }),
    )
    assert.deepEqual(numbers, Array(5).fill([true, '18px', '600']))
    assert.deepEqual(
      await p
        .locator(
          '.usage-page,.u-wrap,.usage-page .scroll,.u-header,.u-tools,.u-kpis,.u-kpis article,.u-charts',
        )
        .evaluateAll((nodes) =>
          nodes.filter((n) => n.scrollWidth > n.clientWidth + 2).map((n) => n.className),
        ),
      [],
    )
  }
  await fits()
  await p.mouse.move(10, 15)
  if (process.env.EGRI_UI_PREVIEW)
    await p.screenshot({ path: process.env.EGRI_UI_PREVIEW + '/desktop.png' })
  await btn('折线图').click()
  assert.equal(await p.locator('.u-plot path').count(), 2)
  await p.locator('.u-hit button').nth(7).hover()
  assert.match(await p.locator('.u-tip').innerText(), /07:00 · 未报告/)
  assert.match((await p.locator('.u-plot path').first().getAttribute('d'))!, /M.*M/)
  assert.equal(await p.locator('.u-hit button').nth(6).getAttribute('aria-label'), '06:00 · 0 tokens')
  await p.locator('.u-hit button').nth(9).hover()
  assert.match(await p.locator('.u-tip').innerText(), /09:00/)
  await trend.getByRole('button', { name: 'Agent', exact: true }).click()
  assert.match(await p.locator('.u-details').innerText(), /Claude Code/)
  await p.locator('.u-legend button').first().click()
  assert.equal(await p.locator('.u-plot path').count(), 1)
  await p.locator('.u-legend button').first().click()
  await trend.getByRole('button', { name: '入口', exact: true }).click()
  await trend.getByRole('button', { name: '缓存写入', exact: true }).click()
  assert.match(await p.locator('.u-legend').innerText(), /群内提问/)
  await btn('近 7 天').click()
  await p.locator('.u-hit button').first().waitFor()
  assert.equal(await p.locator('.u-hit button').count(), 7)
  await p.locator('.u-heat-grid button').nth(-2).click()
  await p.getByText('600 tokens', { exact: true }).waitFor()
  await btn('今天').click()
  await p.locator('.u-legend button').nth(1).waitFor()
  await p.getByLabel('统计范围').selectOption('dev')
  await p.locator('.u-legend button').nth(1).waitFor({ state: 'detached' })
  await p.locator('.u-kpis').waitFor()
  assert.equal(await p.locator('.u-details tbody tr').count(), 1)
  for (const width of [1024, 820, 390, 320]) {
    await p.setViewportSize({ width, height: 844 })
    await fits()
    if (width === 390 && process.env.EGRI_UI_PREVIEW)
      await p.screenshot({ path: process.env.EGRI_UI_PREVIEW + '/mobile.png' })
  }
  await btn('刷新统计').click()
  // A model ID can look exactly like a UI label. Only translate system dimensions.
  add.run('review', 'bot-test', '飞书私聊评审', 'model', '个人助手', at(0, 2), 10, 20, 0, 0)
  add.run('recovery', 'dev', '压缩恢复', 'claude', '助手', at(0, 3), 10, 20, 0, 0)
  await p.setViewportSize({ width: 1400, height: 1000 })
  await btn('设置中心').click()
  await p.locator('.language-picker select').selectOption('en')
  await p.keyboard.press('Escape')
  await p.reload()
  await btn('Token usage').click()
  await p.locator('.u-kpis').waitFor()
  const checkSeries = async (label: string) => {
    for (const section of ['.u-legend', '.u-details']) {
      await p.locator(section).getByText(label, { exact: true }).first().waitFor()
    }
  }
  await checkSeries('个人助手')
  await trend.getByRole('button', { name: 'Agent', exact: true }).click()
  await checkSeries('Personal assistant')
  await checkSeries('Model API')
  await trend.getByRole('button', { name: 'Source', exact: true }).click()
  await checkSeries('Feishu private review')
  await checkSeries('Compaction recovery')
  assert.doesNotMatch(await p.locator('.usage-page').innerText(), /\p{Script=Han}/u)
  assert.deepEqual(errors, [])
  console.log('PASS Chrome · Token 统计 / 维度 / 趋势 / 热力图 / 范围 / 320–1400px')
} finally {
  await browser.close()
  await app.close()
  store.db.close()
}
