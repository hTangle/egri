// Real browser, in-memory Egri and scripted protocol events. No external services.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { chromium } from 'playwright-core'
import { Store, secret } from '../server/store.ts'
import { Hub } from '../server/hub.ts'
import { appFor } from '../server/app.ts'
import { Runtime } from '../server/runtime/manager.ts'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'egri-ui-check-')))
const dir = join(root, 'egri-playground')
mkdirSync(dir)
const token = secret(),
  store = new Store(':memory:', token)
const decisions: boolean[] = []
const code =
  'export function displayRate(rate: number) {\n  return new Intl.NumberFormat("zh-CN", { style: "percent" }).format(rate)\n}'
const runtime = new Runtime(store, {
  roots: [dir],
  files: { claude: 'offline' },
  run: async (_, prompt, out, signal) => {
    out.native('test-ui')
    if (prompt.text === '检查修改') {
      await new Promise<void>((done) => {
        signal.addEventListener('abort', () => done(), { once: true })
        out.ask(
          'one',
          'Bash',
          {
            command: 'npm test -- --run rate.test.ts',
            cwd: dir,
            description: '运行税率格式化的回归测试',
            timeout: 15000,
          },
          (allow) => {
            decisions.push(allow)
            out.finish('end', allow ? '已通过' : '已取消操作')
            done()
          },
        )
      })
      return
    }
    for (const [i, name] of ['Read', 'Bash', 'Edit', 'Bash', 'Read', 'Bash'].entries()) {
      const failed = i === 1
      out.step('s' + i, {
        name,
        input:
          name === 'Bash'
            ? { command: i === 5 ? 'npm run check' : 'npm test -- --run rate.test.ts' }
            : { file_path: 'src/rate.ts' },
      })
      out.step('s' + i, {
        status: failed ? 'failed' : 'completed',
        output: failed ? 'expected 8%, got 800%' : 'OK',
      })
    }
    out.finish(
      'reply',
      [
        '## 税率显示已修复',
        '原始值已经是小数，展示时又乘了一次 100。现在由 **百分比格式化器** 统一处理，接口和数据库保持不变。',
        '| 输入 | 原显示 | 修复后 |',
        '| --- | ---: | ---: |',
        '| 0.08 | 800% | 8% |',
        '| 0.135 | 1350% | 14% |',
        '',
        '```ts',
        code,
        '```',
        '> 回归测试通过，建议再用订单详情页核对舍入规则。',
      ].join('\n'),
    )
  },
})
const app = appFor(new Hub(store), { runtime })
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
try {
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  const { id } = runtime.request({
    op: 'spawn',
    id: 'local',
    directory: dir,
    agent: 'claude',
    model: 'auto/deepseek-v4.1-flash-1214',
  }) as { id: string }
  const context = await browser.newContext({
    locale: 'zh-CN',
    viewport: { width: 1420, height: 950 },
    colorScheme: 'light',
    serviceWorkers: 'block',
  })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.name))
  page.setDefaultTimeout(5000)
  const snap = async (name: string) => {
    if (!process.env.EGRI_UI_SHOTS) return
    await page.waitForTimeout(160)
    await page.screenshot({ path: join(process.env.EGRI_UI_SHOTS, name + '.png') })
  }
  const btn = (name: string) => page.getByRole('button', { name, exact: true })
  const send = async (text: string) => {
    const area = page.locator('.composer textarea')
    await area.fill(text)
    await area.press('Enter')
  }
  await page.route('**/api/state?*', (route) => route.fulfill({ status: 503, json: { error: 'test' } }))
  await page.goto(url + '/#remote/' + id)
  await btn('重新连接').waitFor()
  await page.unroute('**/api/state?*')
  await btn('重新连接').click()
  await page.getByLabel('个人访问密钥').waitFor()
  assert.equal(await page.title(), 'Egri')
  {
    const path = '/egri.svg?v=3'
    const icon = await page.request.get(url + path)
    assert.equal(icon.url(), url + '/egri.svg?v=3')
    assert.ok(icon.ok())
  }
  assert.equal((await page.locator('.wordmark').innerText()).trim(), 'Egri')
  await page.locator('.wordmark img').evaluate((el) => (el as HTMLImageElement).decode())
  assert.equal(await page.locator('.toast').count(), 0)
  await snap('login')
  await page.setViewportSize({ width: 375, height: 812 })
  await snap('mobile-login')
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.setViewportSize({ width: 1420, height: 950 })
  await page.getByLabel('个人访问密钥').fill(token)
  await btn('登录').click()
  await send('订单详情里 8% 的税率显示成了 800%，帮我修一下。')
  await page.locator('.md table').waitFor()
  await btn('Egri 首页').waitFor()
  assert.equal(await page.locator('.side-start strong').innerText(), 'Egri')
  const noBanner = async () => assert.equal(await page.locator('.task-flash').count(), 0)
  const fits = async (selector: string) => {
    const overflow = await page
      .locator(selector)
      .evaluateAll((elements) =>
        elements
          .filter(
            (el) =>
              el.clientWidth > 0 &&
              (el.scrollWidth > el.clientWidth + 1 || el.getBoundingClientRect().right > innerWidth + 1),
          )
          .map((el) => el.className),
      )
    assert.deepEqual(overflow, [], selector + ' should fit the viewport: ' + overflow.join(','))
  }
  await noBanner()
  await snap('chat')
  const codeBlock = page.locator('.code-sample')
  await btn('代码自动换行').click()
  assert.equal(await codeBlock.locator('pre').getAttribute('data-wrap'), 'true')
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: url })
  await btn('复制代码').click()
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), code + '\n')
  const group = page.locator('.step-group')
  await group.locator('.step-toggle').click()
  const term = page.getByLabel('查找执行步骤')
  await term.fill('Bash')
  assert.equal(await group.locator('.step-line').count(), 3)
  await btn('仅看未成功').click()
  assert.equal(await group.locator('.step-line').count(), 1)
  await group.locator('.step-line').click()
  await group.getByText('expected 8%, got 800%', { exact: true }).waitFor()
  await page.locator('.toast').waitFor({ state: 'hidden' })
  await snap('steps')
  await term.fill('absent')
  await group.getByRole('button', { name: '清除筛选' }).click()
  assert.equal(await group.locator('.step-line').count(), 6)
  await group.locator('.step-toggle').click()
  const settings = btn('设置中心')
  const close = async () => {
    await page.keyboard.press('Escape')
    await page.locator('dialog[open]').waitFor({ state: 'hidden' })
  }
  const view = page.locator('html')
  await page.locator('.composer textarea').fill('不要丢失这份草稿')
  await settings.click()
  await btn('鸢尾紫').click()
  await btn('大号').click()
  await btn('紧凑').click()
  await btn('深色').click()
  assert.equal(await view.getAttribute('data-theme'), 'dark')
  await snap('preferences')
  const twin = await page.context().newPage()
  await twin.goto(url)
  await twin.waitForFunction(() => document.documentElement.dataset.theme === 'dark')
  await btn('海洋蓝').click()
  await twin.waitForFunction(() => document.documentElement.dataset.accent === 'ocean')
  await btn('琥珀橙').click()
  assert.equal(await view.getAttribute('data-accent'), 'amber')
  await btn('鸢尾紫').click()
  await twin.close()
  await close()
  assert.equal(await page.locator('.composer textarea').inputValue(), '不要丢失这份草稿')
  await page.reload()
  await codeBlock.waitFor()
  assert.equal(await view.getAttribute('data-theme'), 'dark')
  assert.equal(await view.getAttribute('data-accent'), 'iris')
  assert.equal(await page.locator('.turns .md').evaluate((el) => getComputedStyle(el).fontSize), '17px')
  await noBanner()
  await snap('dark-chat')
  await settings.click()
  await btn('跟随系统').click()
  assert.equal(await view.getAttribute('data-theme'), 'light')
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')
  await btn('账号与工作台').click()
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /任务提醒/ })
    .click()
  await page.getByRole('dialog', { name: '任务提醒' }).waitFor()
  await close()
  for (const width of [320, 390, 768]) {
    await page.setViewportSize({ width, height: 844 })
    await settings.click()
    await fits(
      'html, .mast, .preferences, .appearance-options, .mode-options, .accent-options, .reading-options',
    )
    if (width === 390) await snap('mobile-settings')
    await close()
    await fits('html,.turns,.compose-wrap,.composer,.code-sample,.step-group,.mast')
  }
  await page.setViewportSize({ width: 390, height: 844 })
  assert.equal(await btn('Egri 首页').innerText(), 'Egri')
  await snap('mobile-chat')
  await page.setViewportSize({ width: 1420, height: 950 })
  await send('检查修改')
  await btn('允许一次').waitFor()
  await noBanner()
  await page.locator('.review-card').getByText('运行税率格式化的回归测试').waitFor()
  assert.equal(await page.locator('.review-card pre').textContent(), 'npm test -- --run rate.test.ts')
  await snap('approval')
  await page.setViewportSize({ width: 390, height: 844 })
  await fits('html, .mast, .review-card, .review-buttons, .compose-wrap')
  await snap('mobile-approval')
  await page.locator('.stream').evaluate((el) => (el.scrollTop = 0))
  await page.locator('.jump-review').click()
  await page.locator('.jump-review').waitFor({ state: 'hidden' })
  await btn('拒绝').click()
  await page.getByText('已取消操作', { exact: true }).waitFor()
  assert.deepEqual(decisions, [false])
  await page.setViewportSize({ width: 1420, height: 950 })
  await send('检查修改')
  await btn('允许一次').waitFor()
  let lost = true
  await page.route('**/api/runtime', async (route) => {
    if (lost && route.request().postDataJSON()?.op === 'decide') {
      lost = false
      await route.abort()
      return
    }
    await route.continue()
  })
  await btn('允许一次').click()
  await page.locator('.review-card [role=alert]').waitFor()
  assert.deepEqual(decisions, [false])
  await btn('允许一次').click()
  await page.getByText('已通过', { exact: true }).waitFor()
  assert.deepEqual(decisions, [false, true])
  await page.route('**/api/tasks', (route) => route.fulfill({ status: 503, json: { error: 'test' } }))
  await btn('任务中心').click()
  await page.locator('.task-list [role=alert]').waitFor()
  await noBanner()
  await page.locator('.toast').waitFor({ state: 'hidden' })
  await snap('error')
  await page.unroute('**/api/tasks')
  await btn('重试').click()
  await page.getByLabel('搜索任务').fill('no-matches-for-this-test')
  await page.getByText('没有符合条件的任务').waitFor()
  await snap('filtered')
  await btn('清除筛选').click()
  assert.equal(await page.getByLabel('搜索任务').inputValue(), '')
  await page.locator('.task-row').first().waitFor()
  await snap('tasks')
  await page.setViewportSize({ width: 390, height: 844 })
  await snap('mobile-tasks')
  await page.setViewportSize({ width: 1420, height: 950 })
  for (const name of ['智能体', '成员权限', 'Token 统计']) {
    await btn(name).click()
    await page.getByRole('heading', { name, exact: true }).first().waitFor()
    await snap(name)
    await page.setViewportSize({ width: 390, height: 844 })
    await fits('html,.desk,.mast,main')
    await snap('mobile-' + name)
    await page.setViewportSize({ width: 1420, height: 950 })
  }
  await settings.click()
  await btn('恢复默认').click()
  assert.equal(await view.getAttribute('data-theme'), 'light')
  assert.equal(await view.getAttribute('data-accent'), 'jade')
  await close()
  console.log('Appearance, chat, steps, approval, task reload and layout verified')
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
  app.server.closeAllConnections()
  await app.close()
  store.db.close()
  rmSync(root, { recursive: true, force: true })
}
