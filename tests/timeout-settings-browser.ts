// Isolated owner session. No model, terminal process, or platform connection.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { Hub } from '../server/hub.ts'
import { appFor } from '../server/app.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { Store, secret } from '../server/store.ts'
import { timeoutDefaults } from '../timeouts.ts'

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-timeouts-')))
const token = secret()
const store = new Store(':memory:', token)
const hub = new Hub(store)
const runtime = new Runtime(store, { roots: [dir], files: {} })
const app = appFor(hub, { runtime })
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
try {
  hub.personal = async () => {
    throw Error('unexpected request')
  }
  hub.personalRoots = [dir]
  hub.saveBot(store.accounts.get('admin')!, {
    id: '',
    backend: 'personal',
    name: '个人助手',
    skills: [],
    enabled: true,
    users: [],
    rules: [],
    prompt: '',
    model: 'test-model',
  })
  const address = await app.listen({ port: 0, host: '127.0.0.1' })
  const page = await browser.newPage({
    locale: 'zh-CN',
    serviceWorkers: 'block',
    viewport: { width: 1440, height: 960 },
  })
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.name))
  page.setDefaultTimeout(7000)
  const btn = (name: string) => page.getByRole('button', { name, exact: true })
  const field = (name: string) => page.getByRole('spinbutton', { name, exact: true })
  const open = async () => {
    await btn('设置中心').click()
    await btn('超时设置').click()
    await field('工具审批').waitFor()
  }
  const check = async (name: string) => {
    assert.ok(
      await page
        .locator('.preferences,.timeouts,.timeout-scroll')
        .evaluateAll((nodes) => nodes.every((e) => e.scrollWidth <= e.clientWidth + 1)),
    )
    const dialog = page.getByRole('dialog', { name: '设置中心' })
    const save = await btn('保存设置').boundingBox()
    assert.ok(save && save.y + save.height <= page.viewportSize()!.height)
    if (process.env.EGRI_CAP_SHOTS)
      await dialog.screenshot({ path: join(process.env.EGRI_CAP_SHOTS, name + '.png') })
  }
  await page.goto(address)
  await page.getByLabel('个人访问密钥').fill(token)
  await btn('登录').click()
  await open()
  assert.equal(await field('工具审批').inputValue(), '2')
  await check('timeouts')
  await btn('原生 CLI').click()
  await page.getByText('原生 CLI 时限').scrollIntoViewIfNeeded()
  await page.locator('.native-limits > div').last().waitFor()
  assert.equal(await page.locator('.native-limits > div').count(), 3)
  assert.equal(await field('前台命令默认时限').inputValue(), '')
  await field('前台命令默认时限').fill('35')
  await field('前台命令最长时限').fill('30')
  assert.ok(await btn('保存设置').isDisabled())
  await field('前台命令最长时限').fill('90')
  await field('Codex MCP 工具执行').fill('30')
  await field('OpenCode MCP 工具执行').fill('60')
  await check('native-desktop')
  await btn('保存设置').click()
  await page.getByText('已保存到工作台').waitFor()
  assert.deepEqual(store.timeouts, {
    ...timeoutDefaults,
    claudeBashMinutes: 35,
    claudeBashMaxMinutes: 90,
    codexMcpMinutes: 30,
    opencodeMcpMinutes: 60,
  })
  await btn('任务与审批').click()
  await field('工具审批').fill('0')
  assert.ok(await btn('保存设置').isDisabled())
  await field('工具审批').fill('40')
  await field('私聊启动确认').fill('12')
  await field('编程与评审无进展').fill('29')
  assert.ok(await btn('保存设置').isDisabled())
  await field('编程与评审无进展').fill('30')
  await btn('终端设置').click()
  await field('终端最长使用时间').fill('0')
  await field('终端无输入').fill('45')
  await btn('保存设置').click()
  await page.getByText('已保存到工作台').waitFor()
  assert.equal(store.timeouts.approvalMinutes, 40)
  await page.reload()
  await open()
  assert.equal(await field('工具审批').inputValue(), '40')
  await btn('外观与阅读').click()
  await btn('深色').click()
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')
  await btn('超时设置').click()
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 780 })
    await btn('原生 CLI').click()
    assert.equal(await field('前台命令默认时限').inputValue(), '35')
    assert.equal(await field('Codex MCP 工具执行').inputValue(), '30')
    assert.equal(await field('OpenCode MCP 工具执行').inputValue(), '60')
    await page.locator('.native-limits').scrollIntoViewIfNeeded()
    await check('native-limits-' + width)
    await btn('终端设置').click()
    assert.equal(await field('终端最长使用时间').inputValue(), '0')
    assert.equal(await field('终端无输入').inputValue(), '45')
    await check('terminal-' + width)
    await btn('其他时限').click()
    await field('独立执行端无进展').scrollIntoViewIfNeeded()
    assert.equal(await field('团队与兼容模型无进展').inputValue(), '30')
    assert.equal(await field('普通请求总时限').count(), 0)
    await check('other-' + width)
  }
  await btn('原生 CLI').click()
  await btn('全部沿用 CLI').click()
  await btn('保存设置').click()
  await page.getByText('已保存到工作台').waitFor()
  assert.equal(store.timeouts.approvalMinutes, 40)
  assert.equal(store.timeouts.terminalIdleMinutes, 45)
  assert.equal(store.timeouts.claudeBashMinutes, 0)
  await btn('其他时限').click()
  await btn('恢复全部默认值').click()
  await btn('保存设置').click()
  await page.getByText('已保存到工作台').waitFor()
  assert.deepEqual(store.timeouts, timeoutDefaults)
  await page.locator('.timeout-bot').filter({ hasText: '个人助手' }).click()
  await field('Bash 无进展').waitFor()
  assert.equal(await field('连续无进展超时').inputValue(), '30')
  assert.deepEqual(errors, [])
  console.log('PASS desktop, dark mobile, validation, save, reload and reset')
} finally {
  await browser.close()
  await runtime.shutdown()
  await app.close()
  store.db.close()
  rmSync(dir, { recursive: true, force: true })
}
