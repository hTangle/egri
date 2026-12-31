import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { Hub } from '../server/hub.ts'
import { secret, Store } from '../server/store.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { localProjects } from '../server/runtime/projects.ts'
import { appFor } from '../server/app.ts'

const base = realpathSync(mkdtempSync(join(tmpdir(), 'egri-project-form-')))
const [state, one, two, three] = ['state', 'default', 'new project', '第三个项目'].map((n) => join(base, n))
for (const d of [state, one, two, three]) mkdirSync(d)
const token = secret()
const store = new Store(':memory:', token)
const hub = new Hub(store)
const runtime = new Runtime(store, {
  ...localProjects(store, realpathSync('.'), state, [one], true, undefined, true),
  chooseProject: undefined,
  pluginDir: join(state, 'agents'),
  files: { claude: 'fake', codex: 'fake', opencode: 'fake' },
  run: async () => {
    throw Error('unexpected execution')
  },
})
const app = appFor(hub, { runtime })
const url = await app.listen({ host: '127.0.0.1', port: 0 })
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
try {
  const page = await browser.newPage({
    locale: 'zh-CN',
    viewport: { width: 1300, height: 900 },
    deviceScaleFactor: 1.25,
  })
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.name))
  const probes: string[] = []
  page.on('request', (r) => {
    if (r.url().endsWith('/api/runtime') && r.postDataJSON()?.op === 'machineModels')
      probes.push(r.postDataJSON().directory)
  })
  page.setDefaultTimeout(6000)
  const button = (name: string) => page.getByRole('button', { name, exact: true }).first()
  const dialog = page.getByRole('dialog')
  const model = dialog.getByRole('combobox', { name: '模型', exact: true })
  const compact = dialog.getByRole('combobox', { name: '压缩模型', exact: true })
  const input = dialog.getByLabel('工作目录', { exact: true })
  const select = dialog.getByLabel('已添加的目录')
  await page.goto(url)
  await page.getByLabel('个人访问密钥').fill(token)
  await button('登录').click()
  await button('添加项目').click()
  assert.equal(await input.inputValue(), '')
  assert.ok(await model.isDisabled())
  assert.ok(await button('启动会话').isDisabled())
  await input.fill('missing')
  await input.press('Enter')
  await dialog.getByRole('alert').waitFor()
  assert.match(await dialog.getByRole('alert').innerText(), /绝对路径/)
  assert.deepEqual(probes, [])
  await input.fill(two)
  await input.press('Enter')
  await page.waitForFunction(() => document.querySelectorAll('.server-directory option').length === 3)
  await select.selectOption(one)
  assert.equal(await input.inputValue(), one)
  await select.selectOption(two)
  await button('启动会话').click()
  await dialog.waitFor({ state: 'detached' })
  assert.equal(runtime.detail(page.url().split('#remote/')[1]).session.directory, two)
  await page.reload()
  // Hold the two requests independently so a fast click can't race Agent initialization.
  let releaseAgents!: () => void
  let releaseCatalog!: () => void
  const agentsReady = new Promise<void>((resolve) => {
    releaseAgents = resolve
  })
  const catalogReady = new Promise<void>((resolve) => {
    releaseCatalog = resolve
  })
  const models = Array.from({ length: 250 }, (_, i) => ({
    id: 'test/flash-' + i,
    label: '测试模型 ' + i + ' · routing group',
    efforts: ['low', 'high'],
  }))
  await page.route('**/api/runtime', async (route) => {
    const op = route.request().postDataJSON()?.op
    if (op === 'nativeHistory') return route.fulfill({ json: [] })
    if (op === 'agents') await agentsReady
    if (op === 'machineModels') {
      await catalogReady
      return route.fulfill({ json: { models } })
    }
    await route.continue()
  })
  await button('新建会话').click()
  await select.waitFor()
  assert.equal(await select.locator('option').count(), 3)
  await page.setViewportSize({ width: 390, height: 844 })
  assert.ok(await model.isDisabled())
  const reads = probes.length
  releaseAgents()
  await model.click()
  const search = dialog.getByRole('searchbox', { name: '搜索模型' })
  const rows = dialog.getByRole('listbox').getByRole('option')
  await search.fill('249 FLASH')
  releaseCatalog()
  await rows.getByText('test/flash-249', { exact: true }).waitFor()
  assert.equal(await rows.count(), 1)
  await search.fill('')
  assert.equal(await rows.count(), models.length + 1)
  await search.fill('flash 249')
  await search.press('Enter')
  assert.equal(await model.getAttribute('value'), 'test/flash-249')
  await compact.click()
  await search.fill('flash 138')
  await search.press('Enter')
  assert.equal(await compact.getAttribute('value'), 'test/flash-138')
  assert.equal(await model.getAttribute('value'), 'test/flash-249')
  assert.equal(probes.length, reads + 1)
  await input.fill(three)
  assert.equal(await model.getAttribute('value'), '')
  assert.equal(await compact.getAttribute('value'), '')
  assert.ok(await dialog.evaluate((d) => d.scrollWidth <= d.clientWidth + 1))
  await button('启动会话').click()
  await dialog.waitFor({ state: 'detached' })
  assert.equal(runtime.detail(page.url().split('#remote/')[1]).session.directory, three)
  assert.deepEqual(runtime.index().machines[0].roots, [one, two, three])
  await page.setViewportSize({ width: 1300, height: 900 })
  const agent = dialog.locator('.tool-agents .chosen')
  const permission = dialog.getByRole('combobox', { name: '权限模式', exact: true })
  const effort = dialog.getByRole('combobox', { name: '思考强度', exact: true })
  await button('新建会话').click()
  await dialog.locator('.tool-agents').getByText('Codex', { exact: true }).click()
  assert.equal(await compact.count(), 0)
  await model.click()
  await search.fill('test/flash-249')
  await rows.getByText('test/flash-249', { exact: true }).click()
  await effort.selectOption('high')
  await permission.selectOption('full-access')
  await button('启动会话').click()
  await dialog.waitFor({ state: 'detached' })
  const last = runtime.detail(page.url().split('#remote/')[1]).session
  assert.equal(last.agent, 'codex')
  assert.equal(last.model, 'test/flash-249')
  assert.equal(last.permission, 'full-access')
  assert.equal(last.effort, 'high')
  await page.reload()
  await button('新建会话').click()
  await agent.filter({ hasText: 'Codex' }).waitFor()
  assert.equal(await input.inputValue(), three)
  assert.equal(await model.getAttribute('value'), last.model)
  assert.equal(await effort.inputValue(), 'high')
  assert.equal(await permission.inputValue(), 'full-access')
  await select.selectOption(one)
  assert.equal(await permission.inputValue(), 'default')
  await select.selectOption(three)
  assert.equal(await permission.inputValue(), 'full-access')
  await dialog.locator('.tool-agents').getByText('Claude Code', { exact: true }).click()
  assert.equal(await permission.inputValue(), 'default')
  assert.equal(await model.getAttribute('value'), '')
  await button('关闭').click()
  await page.locator('.composer .run-model').click()
  await page.locator('.run-popup').getByRole('option', { name: '默认模型' }).click()
  await page.locator('.composer .run-model').filter({ hasText: '默认模型' }).waitFor()
  await button('新建会话').click()
  await agent.filter({ hasText: 'Codex' }).waitFor()
  assert.equal(await model.getAttribute('value'), '')
  assert.equal(await permission.inputValue(), 'full-access')
  const chooseAgent = (name: string) =>
    dialog.locator('.tool-agents').getByText(name, { exact: true }).click()
  await chooseAgent('OpenCode')
  assert.equal(await compact.count(), 0)
  await chooseAgent('Claude Code')
  await compact.click()
  await search.fill('custom/compress-1214[1m]')
  await dialog.getByRole('option', { name: /使用自定义 ID/ }).click()
  await model.click()
  await search.fill('test/flash-18')
  await rows.getByText('test/flash-18', { exact: true }).click()
  await permission.selectOption('full-access')
  assert.equal(await compact.getAttribute('value'), 'custom/compress-1214[1m]')
  await button('启动会话').click()
  await dialog.waitFor({ state: 'detached' })
  const claudeId = page.url().split('#remote/')[1]
  assert.equal(runtime.detail(claudeId).session.compactModel, 'custom/compress-1214[1m]')
  await page.reload()
  await button('新建会话').click()
  await compact.getByText('custom/compress-1214[1m]').waitFor()
  await effort.waitFor()
  // Playwright click() auto-scrolls hidden buttons. Measure before any click.
  const launch = button('启动会话')
  async function checkLaunch() {
    assert.match((await launch.getAttribute('aria-describedby')) ?? '', /launch-access/)
    let gap: number | undefined
    for (const position of [0, 0.5, 1]) {
      await dialog.locator('.body').evaluate((el, fraction) => {
        el.scrollTop = fraction * (el.scrollHeight - el.clientHeight)
      }, position)
      const bounds = await launch.evaluate((el) => {
        const card = el.closest('dialog')!.getBoundingClientRect()
        const box = el.getBoundingClientRect()
        const x = box.left + box.width / 2
        return {
          bottomGap: Math.round(Math.min(card.bottom, innerHeight) - box.bottom),
          clickable: [box.top + 2, box.bottom - 2].every((y) => document.elementFromPoint(x, y) === el),
        }
      })
      assert.ok(
        bounds.bottomGap >= 8 && bounds.clickable && (gap === undefined || gap === bounds.bottomGap),
        JSON.stringify({ viewport: page.viewportSize(), position, ...bounds }),
      )
      gap = bounds.bottomGap
      if (process.env.EGRI_LAUNCH_SHOTS && position === 0) {
        await dialog.screenshot({
          path: join(process.env.EGRI_LAUNCH_SHOTS, 'launch-' + page.viewportSize()!.width + '.png'),
          scale: 'css',
        })
      }
    }
  }
  for (const [width, height] of [
    [1066, 1024],
    [1040, 720],
    [390, 844],
    [360, 560],
  ]) {
    await page.setViewportSize({ width, height })
    await checkLaunch()
  }
  await dialog.locator('.acp-help summary').click()
  await checkLaunch()
  await button('导入原生历史').click()
  await dialog.getByLabel('原生会话历史').waitFor()
  assert.equal(await launch.count(), 0)
  await button('新建空白会话').click()
  await checkLaunch()
  await dialog.locator('.acp-help summary').click()
  await page.setViewportSize({ width: 1300, height: 900 })
  await select.selectOption(one)
  await compact.getByText('跟随主模型').waitFor()
  await select.selectOption(three)
  await compact.getByText('custom/compress-1214[1m]').waitFor()
  await chooseAgent('Codex')
  assert.equal(await compact.count(), 0)
  await chooseAgent('Claude Code')
  await compact.getByText('custom/compress-1214[1m]').waitFor()
  await compact.click()
  await rows.getByText('跟随主模型').click()
  await model.click()
  await search.fill('test/flash-20')
  await rows.getByText('test/flash-20', { exact: true }).click()
  await permission.selectOption('plan')
  assert.equal(await launch.getAttribute('aria-describedby'), null)
  await button('启动会话').click()
  await dialog.waitFor({ state: 'detached' })
  const fresh = page.url().split('#remote/')[1]
  assert.equal(runtime.detail(fresh).session.compactModel, undefined)
  assert.equal(runtime.detail(claudeId).session.compactModel, 'custom/compress-1214[1m]')
  await button('新建会话').click()
  await compact.getByText('跟随主模型').waitFor()
  await button('关闭').click()
  // Changing only compression on an older session must not reinstate that session's Full Access.
  await page.goto(url + '/#remote/' + claudeId)
  await page.locator('.composer .run-model').filter({ hasText: 'test/flash-18' }).waitFor()
  await page.locator('.composer .run-settings').click()
  await compact.click()
  await search.fill('custom/second')
  await dialog.getByRole('option', { name: /使用自定义 ID/ }).click()
  await compact.getByText('custom/second').waitFor()
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  await page.reload()
  await button('新建会话').click()
  await compact.getByText('custom/second').waitFor()
  assert.equal(await model.getAttribute('value'), 'test/flash-20')
  assert.equal(await permission.inputValue(), 'plan')
  assert.equal(runtime.detail(fresh).session.compactModel, undefined)
  await compact.click()
  await rows.getByText('跟随主模型').click()
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  await button('新建会话').click()
  await compact.getByText('custom/second').waitFor()
  assert.deepEqual(errors, [])
  console.log('新建会话固定操作区、历史切换、手机启动、目录输入、模型与权限记忆、跨项目隔离通过')
} finally {
  await browser.close()
  app.server.closeAllConnections()
  await app.close()
  store.db.close()
  rmSync(base, { recursive: true, force: true })
}
