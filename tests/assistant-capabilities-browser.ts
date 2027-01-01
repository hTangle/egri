import './fixtures/test-plugins.ts'
// Exercise only an in-memory app, with no office connection or model requests.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { chromium } from 'playwright-core'
import { Hub } from '../server/hub.ts'
import { appFor } from '../server/app.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { Store, secret } from '../server/store.ts'
import { assistantDefaults } from '../shared.ts'

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-capabilities-')))
const token = secret()
const store = new Store(':memory:', token)
const hub = new Hub(store)
hub.personal = async () => {
  throw Error('unexpected agent request')
}
hub.personalRoots = [dir]
hub.personalMemory = true
const runtime = new Runtime(store, { roots: [dir], files: { claude: 'offline' } })
const app = appFor(hub, { runtime })
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
try {
  const owner = store.accounts.get('admin')!
  const other = hub.saveMember(owner, { id: '', name: '其他管理员', role: 'admin', ids: {}, enabled: true })
  const url = '/api/assistant-capabilities'
  assert.equal((await app.inject(url)).statusCode, 401)
  assert.equal(
    (await app.inject({ url, cookies: { egri_native: store.ticket(other.id) } })).statusCode,
    403,
  )
  const { id } = hub.saveBot(owner, {
    id: '',
    backend: 'personal',
    name: '研发助手',
    assistantLimits: { ...assistantDefaults, webSeconds: 480 },
    skills: [],
    enabled: true,
    users: [],
    rules: [],
    prompt: '',
    model: 'auto/deepseek-v4.1-flash-1214[1m]',
  })
  const page = await browser.newPage({
    locale: 'zh-CN',
    serviceWorkers: 'block',
    viewport: { width: 1430, height: 930 },
  })
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.name))
  const address = await app.listen({ port: 0, host: '127.0.0.1' })
  page.setDefaultTimeout(6500)
  const dialog = page.getByRole('dialog')
  const btn = (name: string) => page.getByRole('button', { name, exact: true })
  const field = (name: string) => dialog.getByRole('spinbutton', { name, exact: true })
  const toggle = (name: string) => dialog.getByRole('switch', { name, exact: true })
  const open = async () => {
    if (page.viewportSize()!.width < 800) await btn('导航').click()
    await btn('智能体').click()
    await page
      .locator('.bot-row')
      .filter({ hasText: '研发助手' })
      .getByText('能力与权限', { exact: true })
      .click()
    await dialog.getByText(/1 个项目 ·/).waitFor()
    assert.ok(!(await dialog.innerText()).includes(dir))
    assert.ok(await dialog.locator('.body').evaluate((e) => e.scrollWidth <= e.clientWidth + 1))
    assert.ok(
      await dialog
        .locator('.capability-fields input')
        .evaluateAll((els) => els.every((e) => e.clientWidth > 72)),
    )
    if (process.env.EGRI_CAP_SHOTS)
      await dialog.screenshot({
        path: join(process.env.EGRI_CAP_SHOTS, 'caps-' + page.viewportSize()!.width + '.png'),
      })
  }
  const save = async () => {
    await btn('保存智能体').click()
    await dialog.waitFor({ state: 'hidden' })
  }
  await page.goto(address)
  await page.getByLabel('个人访问密钥').fill(token)
  await btn('登录').click()
  const resources = '**/assets/BotForm-*.js*'
  // Browser preloads can coalesce with a dynamic import or repeat the same URL.
  const attempts = new Set<string>()
  await page.route(resources, (route) => {
    attempts.add(route.request().url())
    return route.fulfill({ status: 404, body: 'missing' })
  })
  const start = await page.evaluate(() => performance.timeOrigin)
  await btn('智能体').click()
  await btn('新建智能体').click()
  await page.getByRole('status').filter({ hasText: '窗口资源加载失败' }).waitFor()
  assert.equal(await page.locator('dialog[open]').count(), 0)
  assert.equal(attempts.size, 2)
  assert.equal([...attempts].filter((url) => new URL(url).searchParams.has('retry')).length, 1)
  await page.unroute(resources)
  await open()
  await dialog.getByText('查看固定限制与隐私保护', { exact: true }).click()
  await dialog.getByText(/编程和评审不限总时长，连续 30 分钟/).waitFor()
  await dialog.getByText('查看固定限制与隐私保护', { exact: true }).click()
  assert.equal(await page.evaluate(() => performance.timeOrigin), start)
  assert.equal(await field('Bash 无进展').inputValue(), '1800')
  for (const [key, value] of [
    ['历史检索范围', '200'],
    ['上下文消息数', '40'],
    ['工具输出长度', '48000'],
    ['群聊历史总长度', '48000'],
    ['群聊单条长度', '4800'],
  ])
    assert.equal(await field(key).inputValue(), value)
  await field('历史检索范围').fill('501')
  assert.ok(await btn('保存智能体').isDisabled())
  await field('历史检索范围').fill('125')
  await field('Bash 无进展').fill('1799')
  assert.equal(await btn('保存智能体').isDisabled(), true)
  await field('Bash 无进展').fill('2400')
  assert.equal(await field('网页咨询超时').count(), 0)
  assert.equal(await field('连续无进展超时').inputValue(), '30')
  await dialog.getByText(/咨询不设总时限/).waitFor()
  await dialog.getByText('这些设置会影响什么？').click()
  await dialog.getByText(/支持按页或关键词/).waitFor()
  await dialog.getByText('这些设置会影响什么？').click()
  await field('群聊历史总长度').fill('5500')
  await field('群聊单条长度').fill('500')
  await field('连续无进展超时').fill('121')
  assert.ok(await btn('保存智能体').isDisabled())
  await field('连续无进展超时').fill('45')
  await field('工具输出长度').fill('33000')
  await field('上下文消息数').fill('24')
  await field('历史上下文长度').fill('42000')
  await dialog.getByText('查看固定限制与隐私保护').click()
  await dialog.getByText(/原始输出超过/).waitFor()
  await dialog.getByText('查看固定限制与隐私保护').click()
  await toggle('本机 Skills').click()
  await toggle('环境查询').click()
  assert.equal(await dialog.getByText('待关闭').count(), 2)
  await dialog.getByText('查看实际执行环境与群聊范围').click()
  await dialog
    .getByText(/未绑定本人账号/)
    .first()
    .waitFor()
  if (process.env.EGRI_CAP_SHOTS) {
    await dialog.getByRole('heading', { name: /私人工具/ }).evaluate((el) => el.scrollIntoView())
    await dialog.screenshot({ path: join(process.env.EGRI_CAP_SHOTS, 'tools.png') })
  }
  await save()
  assert.deepEqual(store.bots.get(id)?.assistantLimits, {
    searchMessages: 125,
    groupChars: 5500,
    groupLineChars: 500,
    idleMinutes: 45,
    bashSeconds: 2400,
    toolChars: 33000,
    historyMessages: 24,
    historyChars: 42000,
  })
  await page.setViewportSize({ width: 390, height: 800 })
  await page.reload()
  await open()
  assert.equal(await field('工具输出长度').inputValue(), '33000')
  assert.equal(await field('历史检索范围').inputValue(), '125')
  assert.equal(await field('上下文消息数').inputValue(), '24')
  assert.equal(await field('群聊历史总长度').inputValue(), '5500')
  assert.equal(await field('连续无进展超时').inputValue(), '45')
  assert.equal(await toggle('本机 Skills').isChecked(), false)
  await toggle('允许本人使用工具').click()
  assert.ok(await toggle('只读 Bash').isDisabled())
  await toggle('允许本人使用工具').click()
  assert.equal(await toggle('本机 Skills').isChecked(), false)
  await btn('恢复默认值').click()
  assert.equal(await field('历史上下文长度').inputValue(), '48000')
  await save()
  assert.deepEqual(store.bots.get(id)?.assistantLimits, assistantDefaults)
  assert.deepEqual(store.bots.get(id)?.assistantTools, {
    bash: true,
    skills: false,
    environment: false,
    dispatch: true,
    schedules: true,
  })
  assert.deepEqual(errors, [])
  console.log(
    'verified status, invalid bounds, desktop save, mobile reload, defaults and no path disclosure',
  )
} finally {
  await browser.close()
  app.server.closeAllConnections()
  await app.close()
  store.db.close()
  rmSync(dir, { recursive: true, force: true })
}
