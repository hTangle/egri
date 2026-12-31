// Isolated browser and native CLI discovery. Only send real prompts when explicitly given model IDs.
// Full Access is exercised in the temporary database, never by an elevated CLI.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { chromium } from 'playwright-core'
import { nativeAgents, remoteAgents } from '../shared.ts'
import type { RemoteCatalog } from '../shared.ts'
import { selectCodex } from '../server/local-codex.ts'
import { appFor } from '../server/app.ts'
import { Hub } from '../server/hub.ts'
import { Store, secret } from '../server/store.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { execute } from '../server/runtime/execute.ts'

const agents = process.argv.slice(2)
assert.ok(
  agents.every((name) => nativeAgents.some((a) => a === name)),
  '请指定 claude、codex 或 opencode',
)
const base = realpathSync(mkdtempSync(join(tmpdir(), 'egri-choices-')))
const directory = join(base, 'workspace')
execFileSync('git', ['init', '-q', directory])
const token = secret()
const store = new Store(':memory:', token)
const hub = new Hub(store)
const runtime = new Runtime(store, {
  roots: [directory],
  files: {
    codex: selectCodex(process.env.PATH ?? '', process.env.EGRI_CODEX_BIN).file,
    claude: 'claude',
    opencode: 'opencode',
  },
  run: async (file, prompt, out, signal) => {
    if (
      prompt.permission === 'full-access' ||
      !process.env['EGRI_TEST_' + prompt.agent.toUpperCase() + '_MODEL']
    )
      return '测试禁止使用该执行配置'
    return execute(file, prompt, out, signal)
  },
})
const app = appFor(hub, { secure: false, runtime })
const url = await app.listen({ port: 0, host: '127.0.0.1' })
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
try {
  for (const agent of nativeAgents) {
    if (agents.length && !agents.includes(agent)) continue
    const model = process.env['EGRI_TEST_' + agent.toUpperCase() + '_MODEL']
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1350, height: 820 } })
    const issues: string[] = []
    page.on('dialog', (d) => {
      issues.push('unexpected confirmation')
      void d.dismiss()
    })
    page.on('pageerror', (e) => issues.push(e.name))
    page.on('request', (r) => {
      if (r.url().includes('/api/bridge')) issues.push('unexpected 远端')
    })
    page.setDefaultTimeout(18000)
    const shot = async (name: string) => {
      if (process.env.EGRI_SETTINGS_SHOTS)
        await page.screenshot({ path: join(process.env.EGRI_SETTINGS_SHOTS, agent + '-' + name + '.png') })
    }
    const btn = (name: string) => page.getByRole('button', { name, exact: true })
    const control = page.locator('.composer .run-model')
    const access = page.locator('.composer .run-mode')
    const input = page.locator('.composer textarea')
    const options = page.locator('.run-popup .run-items')
    try {
      await page.goto(url)
      await page.getByLabel('个人访问密钥').fill(token)
      await btn('登录').click()
      await btn('新建会话').first().click()
      await page.locator('.tool-agents').getByText(remoteAgents[agent], { exact: true }).click()
      await page.locator('.tool-agents .chosen').filter({ hasText: remoteAgents[agent] }).waitFor()
      const dialog = page.getByRole('dialog')
      const models = dialog.getByRole('combobox', { name: '模型', exact: true })
      const filter = dialog.getByRole('searchbox', { name: '搜索模型' })
      const list = dialog.getByRole('listbox', { name: '可选模型' }).getByRole('option')
      const values = () =>
        list.evaluateAll((els) => els.map((el) => (el as HTMLButtonElement).value).filter(Boolean))
      await models.click()
      await list.nth(1).waitFor({ state: 'attached' })
      const ids = await values()
      const catalog = (await runtime.request({
        op: 'machineModels',
        agent,
        directory,
        id: 'local',
      })) as RemoteCatalog
      const expected = catalog.models.map((m) => m.id)
      assert.ok(
        ids.length === expected.length && ids.every((m) => expected.includes(m)),
        '新建会话模型列表与目录不一致',
      )
      assert.equal(new Set(ids).size, ids.length, '模型列表重复')
      const picked = model || ids[0]
      assert.ok(ids.includes(picked), agent + ' 指定模型未出现在 CLI 目录')
      await shot('create')
      const initial = model ? '' : ids.find((id) => id !== picked) || ''
      const compact = dialog.getByRole('combobox', { name: '压缩模型', exact: true })
      assert.equal(await compact.count(), agent === 'claude' ? 1 : 0)
      const alternate =
        agent === 'claude' && !model
          ? ids.find((id) => /1214/.test(id) && id !== initial) || picked
          : undefined
      const permission = dialog.getByRole('combobox', { name: '权限模式', exact: true })
      if (!model) {
        await filter.fill('missing model no-results-341')
        await filter.press('Enter')
        await dialog.getByText(/没有匹配的模型/).waitFor()
        assert.equal(await models.getAttribute('value'), '')
        await filter.fill(initial)
        await filter.press('Enter')
        assert.equal(await models.getAttribute('value'), initial)
        if (alternate) {
          await compact.click()
          assert.deepEqual(await values(), ids, '压缩模型和主模型目录不一致')
          await filter.fill(alternate)
          await filter.press('Enter')
          assert.equal(await compact.getAttribute('value'), alternate)
          assert.equal(await models.getAttribute('value'), initial)
        }
        await permission.selectOption(agent === 'opencode' ? 'build' : 'full-access')
      } else await filter.press('Escape')
      await btn('启动会话').click()
      await page.waitForURL(/#remote\/[a-f0-9-]+$/)
      await dialog.waitFor({ state: 'detached' })
      await control.waitFor()
      const id = page.url().split('#remote/')[1]
      const state = () => runtime.detail(id).session
      assert.equal(state().model, initial)
      assert.equal(state().compactModel, alternate)
      if (!model) {
        const label = agent === 'opencode' ? 'Build' : 'Full Access'
        await access.filter({ hasText: label }).click()
        await options.getByText(agent === 'opencode' ? '跟随 CLI' : '默认审批', { exact: true }).click()
        await access.filter({ hasText: agent === 'opencode' ? '跟随 CLI' : '默认审批' }).waitFor()
      }
      const seed = 'ABC' + randomBytes(4).toString('hex')
      async function turn(text: string, expected: string) {
        const before = runtime.detail(id).messages.length
        const visible = await page.locator('.assistant').count()
        await input.fill(text)
        await btn('发送').click()
        await page.waitForFunction(
          (n) =>
            document.querySelectorAll('.assistant').length > n || !!document.querySelector('.turns .error'),
          visible,
          { timeout: 100000 },
        )
        const deadline = Date.now() + 90000
        while (state().thinking && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100))
        assert.equal(state().thinking, false)
        const reply = runtime.detail(id).messages.slice(before)
        assert.ok(
          !reply.some((m) => m.role === 'error') &&
            reply.some((m) => m.role === 'agent' && m.text.includes(expected)),
          agent + ' 未收到预期答复',
        )
        await page.locator('.composer .run-mode:enabled').waitFor()
      }
      if (model) await turn('不用工具。记住代号 ' + seed + '，只回复 OK。', 'OK')
      const thread = state().nativeId
      await input.fill('待发送的草稿')
      await control.click()
      await options.getByText(picked, { exact: true }).waitFor()
      const buttons = options.locator('button')
      const displayed = await buttons.evaluateAll((els) =>
        els.map((el) => (el as HTMLButtonElement).value).filter(Boolean),
      )
      assert.ok(
        displayed.length === expected.length && expected.every((id) => displayed.includes(id)),
        '输入框列表漏项',
      )
      await shot('models')
      const search = page.getByLabel('搜索模型')
      const named = catalog.models.find((m) => m.label && !m.id.includes(m.label))
      if (named?.label) {
        await search.fill(named.label)
        await options.getByText(named.id, { exact: true }).waitFor()
      }
      const last = catalog.models.at(-1)!
      await search.fill(last.id)
      await options.getByText(last.id, { exact: true }).waitFor()
      if (last.hidden) await options.getByText('CLI 默认隐藏，可能无法调用').first().waitFor()
      await search.fill(picked)
      await options.getByText(picked, { exact: true }).click()
      await control.filter({ hasText: picked.replace(/^gpt-/, 'GPT-') }).waitFor()
      assert.equal(state().model, picked)
      assert.equal(state().compactModel, alternate)
      assert.equal(await input.inputValue(), '待发送的草稿')
      await access.click()
      await shot('permission')
      if (agent === 'opencode') {
        assert.equal(await options.getByText('Full Access').count(), 0)
      } else {
        await options.getByText('Full Access', { exact: false }).click()
        await access.filter({ hasText: 'Full Access' }).waitFor()
        assert.equal(state().permission, 'full-access')
        await access.click()
      }
      const label = { codex: '只读', claude: '默认审批', opencode: 'Plan' }[agent]
      await options.getByText(label, { exact: true }).click()
      await access.filter({ hasText: label }).waitFor()
      await page.reload()
      await control.filter({ hasText: picked.replace(/^gpt-/, 'GPT-') }).waitFor()
      await access.filter({ hasText: label }).waitFor()
      await page.locator('.composer .run-settings').click()
      await dialog.locator('[role="status"]').filter({ hasText: '正在读取' }).waitFor({ state: 'hidden' })
      await models.click()
      await list.nth(ids.length).waitFor({ state: 'attached' })
      const settingsIds = await values()
      assert.ok(
        ids.length === settingsIds.length && ids.every((m, i) => m === settingsIds[i]),
        '会话设置模型列表与新建会话不一致',
      )
      await filter.fill(picked)
      await list.filter({ hasText: picked }).first().waitFor()
      await filter.press('Escape')
      assert.equal(await models.getAttribute('value'), picked)
      assert.ok(await dialog.isVisible())
      await btn('关闭').click()
      await page.setViewportSize({ width: 390, height: 820 })
      await access.click()
      await options.getByText(label, { exact: true }).waitFor()
      await shot('mobile')
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      await page.keyboard.press('Escape')
      await control.click()
      await buttons.nth(ids.length).waitFor({ state: 'attached' })
      await shot('mobile-models')
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      await options.getByText(picked, { exact: true }).click()
      if (model) {
        await turn('不用工具。只输出我在上轮让你记住的完整代号。', seed)
        assert.ok(thread && thread === state().nativeId)
      }
      assert.deepEqual(issues, [])
      console.log(
        agent,
        ids.length,
        '个模型，权限直接生效、切换、刷新与移动端通过',
        model ? '已用所选模型续接原生会话' : '仅发现，未调用模型',
      )
    } catch (err) {
      await shot('failure')
      console.error(
        agent,
        '失败',
        err instanceof Error
          ? [err.name, err.stack?.split('\n').find((l) => l.includes('settings-browser.ts:'))]
          : 'error',
        runtime
          .index()
          .sessions.filter((s) => s.agent === agent)
          .map((s) => [s.thinking, s.permission, runtime.detail(s.id).messages.map((m) => m.role)]),
      )
      process.exitCode = 1
    } finally {
      await page.close()
    }
  }
} finally {
  await browser.close()
  app.server.closeAllConnections()
  await app.close()
  store.db.close()
  rmSync(base, { recursive: true, force: true })
}
