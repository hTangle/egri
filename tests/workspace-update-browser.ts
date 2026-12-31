// Exercise production HTML, state headers and a real navigation. No external service.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { Hub } from '../server/hub.ts'
import { appFor } from '../server/app.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { Store, secret } from '../server/store.ts'

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-update-')))
const token = secret()
const store = new Store(':memory:', token)
let release!: () => void
const hold = new Promise<void>((resolve) => {
  release = resolve
})
let runs = 0,
  stops = 0
const runtime = new Runtime(store, {
  roots: [dir],
  files: { claude: 'offline' },
  run: async (_, p, out, signal) => {
    if (p.text === '进行中的任务') {
      runs++
      signal.addEventListener('abort', () => stops++, { once: true })
      await hold
    }
    out.finish('done', '已处理 ' + p.text)
  },
})
const hub = new Hub(store)
hub.personal = async () => {
  throw Error('Unexpected assistant invocation')
}
const app = appFor(hub, { runtime })
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
try {
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  const spawn = () =>
    (
      runtime.request({
        op: 'spawn',
        id: 'local',
        directory: dir,
        agent: 'claude',
        model: 'auto/deepseek-v4.1-flash-1214[1m]',
      }) as { id: string }
    ).id
  const id = spawn()
  for (let i = 1; i <= 135; i++) {
    await runtime.request({ op: 'send', id, text: '历史 ' + i })
    await tick()
  }
  const other = spawn()
  const owner = store.accounts.get('admin')!
  const bot = hub.saveBot(owner, {
    id: '',
    backend: 'personal',
    name: '隔离助手',
    skills: [],
    rules: [],
    prompt: '',
    enabled: true,
    users: [],
    model: 'auto/deepseek-v4.1-flash-1214[1m]',
  })
  const local = hub.create(owner, { bot: bot.id })
  for (let i = 0; i < 36; i++) store.add(local.id, { role: 'user', body: '本机测试 ' + i })
  const page = await browser.newPage({
    locale: 'zh-CN',
    viewport: { width: 1320, height: 800 },
    serviceWorkers: 'block',
  })
  page.setDefaultTimeout(13000)
  const errors: string[] = []
  page.on('pageerror', (err) => errors.push(err.name))
  let navigations = 0,
    probes = 0
  let old = true
  const original = '0'.repeat(20)
  const html = await app.inject('/')
  assert.equal(html.headers['cache-control'], 'no-store')
  const build = html.body.match(/<meta name="egri-ui" content="([\da-f]{20})"/)?.[1]
  assert.ok(build)
  const state = await app.inject({ url: '/api/state', cookies: { egri_native: store.ticket('admin') } })
  assert.equal(state.headers['x-egri-ui'], build)
  await page.route(url + '/', async (route) => {
    if (route.request().isNavigationRequest()) navigations++
    else probes++
    const body = old ? html.body.replace(build, original) : html.body
    await route.fulfill({ body, contentType: 'text/html' })
  })
  await page.route(url + '/api/state?*', async (route) => {
    const response = await route.fetch()
    return route.fulfill({
      response,
      headers: { ...response.headers(), 'x-egri-ui': old ? original : build },
    })
  })
  await page.goto(url + '/#remote/' + other)
  const box = page.locator('.composer textarea')
  const stream = page.locator('.stream')
  const btn = (name: string) => page.getByRole('button', { name, exact: true })
  await page.getByLabel('个人访问密钥').fill(token)
  await btn('登录').click()
  await box.fill('另一会话草稿')
  await page.goto(url + '/#remote/' + id)
  await btn('加载更早的消息').click()
  await page.getByText('历史 1', { exact: true }).waitFor()
  const draft = '不应自动发送\n正在核对测试记录'
  await box.fill(draft)
  await box.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(4, 4))
  const scrollAnchor = async () =>
    stream.evaluate((el) => {
      const y = el.getBoundingClientRect().top
      const row = Array.from(el.querySelectorAll<HTMLElement>('[data-turn-id]')).find(
        (n) => n.getBoundingClientRect().bottom > y,
      )!
      return [row.dataset.turnId, Math.round(row.getBoundingClientRect().top - y)]
    })
  await stream.evaluate((el) => (el.scrollTop = 1206))
  const before = await scrollAnchor()
  await page.evaluate(() =>
    document.activeElement?.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })),
  )
  old = false
  await page.waitForTimeout(5300)
  assert.equal(navigations, 1)
  assert.equal(probes, 1)
  await page.evaluate(() =>
    document.activeElement?.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })),
  )
  await page.waitForFunction(
    (v) => document.querySelector('meta[name="egri-ui"]')?.getAttribute('content') === v,
    build,
  )
  await page.getByText('历史 1', { exact: true }).waitFor()
  await page.waitForTimeout(450)
  assert.deepEqual(await scrollAnchor(), before)
  assert.equal(await box.inputValue(), draft)
  assert.deepEqual(
    await box.evaluate((el: HTMLTextAreaElement) => [document.activeElement === el, el.selectionStart]),
    [true, 4],
  )
  assert.equal(await page.evaluate(() => sessionStorage.getItem('egri.ui.handoff')), null)
  assert.equal(navigations, 2)
  assert.equal(new URL(page.url()).hash, '#remote/' + id)
  console.log('Reopened paginated history at the same turn and pixel offset with caret and draft')
  await page.goto(url + '/#remote/' + other)
  await page.waitForFunction(
    () => document.querySelector<HTMLTextAreaElement>('.composer textarea')?.value === '另一会话草稿',
  )
  await page.setViewportSize({ width: 390, height: 800 })
  await box.fill('进行中的任务')
  await box.press('Enter')
  await page.getByText('进行中的任务', { exact: true }).waitFor()
  await box.fill('下一个问题')
  old = true
  await page.waitForTimeout(5800)
  assert.equal(navigations, 2)
  assert.equal(runs, 1)
  assert.equal(stops, 0)
  release()
  await page.waitForFunction(
    (v) => document.querySelector('meta[name="egri-ui"]')?.getAttribute('content') === v,
    original,
  )
  await page.getByText('已处理 进行中的任务', { exact: true }).waitFor()
  assert.equal(await box.inputValue(), '下一个问题')
  assert.equal(navigations, 3)
  assert.equal(runs, 1)
  assert.equal(stops, 0)
  assert.deepEqual(errors, [])
  console.log('Mobile rollback waited for completion and did not replay the job')
  await page.goto(url + '/#' + local.id)
  await page.getByText('本机测试 35', { exact: true }).waitFor()
  await box.fill('仅保留咨询草稿')
  await page.getByLabel('选择消息附件').setInputFiles('public/app-192.png')
  await btn('移除图片 1').waitFor()
  old = false
  await page.waitForTimeout(5500)
  assert.equal(navigations, 3)
  await btn('移除图片 1').click()
  await stream.evaluate((el) => (el.scrollTop = el.scrollHeight))
  await page.waitForFunction(
    (v) => document.querySelector('meta[name="egri-ui"]')?.getAttribute('content') === v,
    build,
  )
  await page.getByText('本机测试 35', { exact: true }).waitFor()
  assert.equal(await box.inputValue(), '仅保留咨询草稿')
  assert.ok(await stream.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop < 3))
  assert.equal(navigations, 4)
  assert.deepEqual(errors, [])
  console.log('Assistant deferred for an unsent image and restored the draft at the bottom')
  // A transfer from another account must be consumed but never shown.
  await page.evaluate(() => {
    const time = Date.now()
    history.replaceState({ ...history.state, egriSwap: { time } }, '')
    sessionStorage.setItem(
      'egri.ui.handoff',
      JSON.stringify({
        owner: 'other',
        url: location.href,
        time,
        drafts: [['local/' + location.hash.slice(1), 'wrong account']],
      }),
    )
  })
  await page.reload()
  await page.getByText('本机测试 35', { exact: true }).waitFor()
  assert.equal(await box.inputValue(), '')
  assert.equal(await page.evaluate(() => sessionStorage.getItem('egri.ui.handoff')), null)
  assert.deepEqual(errors, [])
} finally {
  release()
  await browser.close()
  app.server.closeAllConnections()
  await app.close()
  store.db.close()
  rmSync(dir, { recursive: true, force: true })
}
