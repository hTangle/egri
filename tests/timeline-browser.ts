// Isolated runtime. Reproduce long threads without calling a model or a messaging service.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { topicFixture } from './topic-fixture.ts'

const counts = [119, 16, 434, 10, 1, 15]
const title = '排查模型检查失败'
let turn = 0
const f = await topicFixture(async (_, p, out) => {
  if (p.text.startsWith('历史问题')) {
    out.finish('end', '回复' + p.text.slice(4))
    return
  }
  out.native(p.nativeId || 'timeline-test')
  const n = counts[turn++]
  for (let i = 1; i <= n; i++) {
    out.step(String(i), { name: 'Bash', input: { command: 'echo ' + i } })
    out.step(String(i), {
      status: 'completed',
      output: '执行结果 ' + turn + '/' + i + '\n' + 'x'.repeat(1500),
    })
  }
  out.finish('reply', '本轮完成 ' + turn + (p.requestTitle ? '\n<!--egri-title:' + title + '-->' : ''))
})
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
try {
  const id = f.create()
  for (let i = 0; i < counts.length; i++)
    await f.send(id, i ? '第' + (i + 1) + '轮' : '{\n  "name": "演练"\n}为啥检查失败？')
  const long = f.create()
  for (let i = 1; i <= 330; i++) await f.send(long, '历史问题' + i)
  const url = await f.app.listen({ host: '127.0.0.1', port: 0 })
  const page = await browser.newPage({ locale: 'zh-CN' })
  page.setDefaultTimeout(5000)
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.name))
  await page.goto(url + '/#remote/' + id)
  await page.getByLabel('个人访问密钥').fill(f.token)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  for (const width of [1280, 390]) {
    if (width === 390) {
      await page.setViewportSize({ width, height: 844 })
      await page.reload()
    }
    const groups = page.locator('.step-group')
    await groups.first().waitFor()
    assert.equal(await page.locator('.turns .me').count(), counts.length)
    assert.deepEqual(
      await groups.locator('.step-toggle span:not(.step-collapse)').allTextContents(),
      counts.map((n) => n + ' 步'),
    )
    assert.ok((await page.locator('.thread-name').innerText()).includes(title))
    const longest = groups.nth(2)
    await longest.locator('.step-toggle').click()
    assert.equal(await longest.locator('.step-line').count(), 434)
    await longest.locator('.step-line').last().click()
    await longest.locator('.step-block pre').filter({ hasText: '执行结果 3/434' }).waitFor()
    const header = longest.locator('.step-toggle')
    const stream = page.locator('.stream:has(.step-group)')
    const inView = async () => {
      const area = await stream.boundingBox()
      const rect = await header.boundingBox()
      assert.ok(
        area && rect && rect.y >= area.y - 1 && rect.y + rect.height <= area.y + area.height + 1,
        JSON.stringify({ area, rect }),
      )
    }
    await inView()
    await longest
      .locator('.step-line')
      .nth(219)
      .evaluate((el) => el.scrollIntoView({ block: 'center' }))
    await inView()
    const close = await header.getByText('收起').boundingBox()
    assert.ok(close)
    await page.mouse.click(close.x + close.width / 2, close.y + close.height / 2)
    await longest.locator('.step-line').first().waitFor({ state: 'detached' })
    await inView()
    const single = groups.nth(4)
    await single.locator('.step-line').click()
    await single.locator('.step-block pre').filter({ hasText: '执行结果 5/1' }).waitFor()
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  }
  counts.push(2)
  await f.send(id, '第七轮')
  await page.locator('.turns .me').filter({ hasText: '第七轮' }).waitFor()
  const latest = page.locator('.step-group').last()
  await latest
    .locator('.step-toggle span')
    .filter({ hasText: /^2 步$/ })
    .waitFor()
  await latest.locator('.step-line').last().click()
  await latest.locator('.step-block pre').filter({ hasText: '执行结果 7/2' }).waitFor()
  assert.equal(await page.locator('.turns .me').count(), 7)
  assert.equal(await page.locator('.single-reply').count(), 0)
  await page.goto(url + '/#remote/' + long)
  const btn = (name: string) => page.getByRole('button', { name, exact: true })
  const items = page.locator('.turns .me')
  await page.getByText('历史问题330', { exact: true }).waitFor()
  assert.equal(await items.count(), 100)
  let reads = 0
  await page.route('**/api/runtime', async (route) => {
    if (route.request().postDataJSON().op === 'older' && ++reads === 2) {
      await new Promise((resolve) => setTimeout(resolve, 450))
    }
    await route.continue().catch(() => {})
  })
  await page.getByTitle('更多操作', { exact: true }).click()
  await page.locator('.thread-bar .popover').getByText('查看全部记录').click()
  await page.getByText(/已读取 200 条/).waitFor()
  await btn('暂停加载').click()
  await btn('加载更早的消息').waitFor()
  assert.equal(await items.count(), 200)
  await btn('查看全部记录').click()
  await btn('回到最新消息').waitFor()
  assert.equal(await items.count(), 330)
  assert.equal(await page.locator('.turns .assistant').count(), 330)
  assert.equal(await page.locator('.single-reply').count(), 330)
  assert.ok(await page.locator('.stream').evaluate((el) => el.scrollTop < 5))
  assert.ok((await items.first().textContent())?.includes('历史问题1'))
  await btn('回到最新消息').click()
  assert.ok(
    await page.locator('.stream').evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop < 5),
  )
  await page.reload()
  await btn('加载更早的消息').waitFor()
  await btn('查看全部记录').click()
  await btn('回到最新消息').waitFor()
  assert.equal(await items.count(), 330)
  assert.deepEqual(errors, [])
  assert.equal(turn, 7)
  console.log('桌面与手机的首轮标题、执行步骤、330 轮记录加载、暂停续载和返回最新消息通过。')
} finally {
  await browser.close()
  await f.close()
}
