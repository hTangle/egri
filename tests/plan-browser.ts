// The optional live path requires a dedicated, isolated CLI wrapper. Never reuse a production session.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { Hub } from '../server/hub.ts'
import { secret, Store } from '../server/store.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { execute } from '../server/runtime/execute.ts'
import { appFor } from '../server/app.ts'

const live = process.argv.includes('--live')
const file = live ? process.env.EGRI_TEST_CLAUDE_BIN : 'test'
const model = live ? process.env.EGRI_TEST_CLAUDE_MODEL : 'test/claude'
assert.ok(file && model && (!live || existsSync(file)))
const directory = realpathSync(mkdtempSync(join(tmpdir(), 'egri-plan-ui-')))
const token = secret()
const store = new Store(':memory:', token)
const modes: string[] = []
const runtime = new Runtime(store, {
  roots: [directory],
  files: { claude: file },
  run: async (bin, prompt, out, signal) => {
    const permissionMode = (mode: string) => {
      modes.push(mode)
      out.permissionMode?.(mode)
    }
    if (live) return execute(bin, prompt, { ...out, permissionMode }, signal)
    out.native(crypto.randomUUID())
    permissionMode(prompt.permission!)
    if (prompt.permission === 'plan') {
      const approved = await new Promise<boolean>((resolve) =>
        out.ask(
          'exit',
          'ExitPlanMode',
          { plan: '测试计划：回复一次 PLAN-OK', planFilePath: '/tmp/demo.md' },
          resolve,
        ),
      )
      if (approved) {
        permissionMode('default')
        await new Promise((resolve) => setTimeout(resolve, 1000))
      }
      out.finish('answer', approved ? 'PLAN-OK' : 'STOP')
    } else out.finish('answer', 'FULL-OK')
    return undefined
  },
})
const app = appFor(new Hub(store), { runtime })
const url = await app.listen({ host: '127.0.0.1', port: 0 })
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
try {
  const page = await browser.newPage({ locale: 'zh-CN' })
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.name))
  page.setDefaultTimeout(live ? 85000 : 6500)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const mode = page.locator('.composer .run-mode')
  const input = page.locator('.composer textarea')
  const plan =
    '/plan 在这个空白临时目录里测试计划审批。无需读取资料。用 Write 写入系统指定的计划文件，内容仅为“测试计划：回复一次 PLAN-OK”，随后调用 ExitPlanMode 请求批准该计划，获批后只输出 PLAN-OK。不能执行命令，不得操作其他文件，不调用子代理，拒绝则停止。'
  for (const action of ['full', 'approve', 'reject']) {
    modes.length = 0
    const { id } = runtime.request({
      op: 'spawn',
      id: 'local',
      agent: 'claude',
      directory,
      permission: 'full-access',
      confirmFullAccess: true,
      model,
    }) as { id: string }
    runtime.request({ op: 'rename', id, title: '测试 ' + action })
    await page.goto(url + '/#remote/' + id)
    if (action === 'full') {
      await page.getByLabel('个人访问密钥').fill(token)
      await button('登录').click()
    }
    await page
      .getByText('测试 ' + action, { exact: true })
      .last()
      .waitFor()
    await mode.getByText('Full Access').waitFor()
    await input.fill(action === 'full' ? '不要使用任何工具，不操作文件。仅回复 FULL-OK。' : plan)
    await button('发送').click()
    if (action !== 'full') {
      await page.getByText('审核执行计划', { exact: true }).waitFor()
      assert.match(await page.locator('.review-card pre').innerText(), /PLAN-OK/)
      assert.equal(await mode.innerText(), '计划模式')
      assert.equal(await mode.evaluate((el) => el.classList.contains('full-access')), false)
      await page.getByText(/本轮计划模式.*下轮设置为Full Access/).waitFor()
      if (action === 'reject') {
        await page.setViewportSize({ width: 390, height: 844 })
        await page.reload()
        await button('暂不退出').waitFor()
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      }
      await button(action === 'approve' ? '批准计划并退出' : '暂不退出').click()
      if (action === 'approve') await mode.getByText('默认审批').waitFor()
    } else
      await page
        .locator('.assistant')
        .getByText(/FULL-OK/)
        .first()
        .waitFor()
    await page.locator('.composer .run-mode:enabled').waitFor()
    const detail = runtime.detail(id)
    assert.equal(detail.session.thinking, false)
    assert.equal(detail.session.permission, 'full-access')
    assert.equal(await mode.innerText(), 'Full Access')
    assert.equal(detail.approvals.length, 0)
    assert.equal(modes[0], action === 'full' ? 'full-access' : 'plan')
    assert.equal(modes.includes('default'), action === 'approve')
    if (action === 'approve')
      assert.ok(detail.messages.some((m) => m.role === 'agent' && m.text.includes('PLAN-OK')))
    console.log(live ? 'CLI' : 'fixture', action, modes.join(' → '), 'next', detail.session.permission)
  }
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
  await runtime.shutdown()
  app.server.closeAllConnections()
  await app.close()
  store.db.close()
  rmSync(directory, { recursive: true, force: true })
}
