// No channel credentials. --live enables two real model tasks in an isolated project.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { Store, secret } from '../server/store.ts'
import { Hub } from '../server/hub.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { appFor } from '../server/app.ts'
import { personalAssistant } from '../server/assistant.ts'
import { setTimeout as wait } from 'node:timers/promises'

const live = process.argv.includes('--live')
const model = process.env.EGRI_TEST_MODEL
const token = secret()
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-work-browser-')))
const store = new Store(':memory:', token)
const hub = new Hub(store)
hub.personal = live
  ? personalAssistant
  : async () => ({ answer: 'P22 · 731', usage: { input: 13, output: 4 } })
const user = store.accounts.get('admin')!
const bot = hub.saveBot(user, {
  id: '',
  name: '交接测试',
  enabled: true,
  backend: 'personal',
  model,
  users: [],
  rules: [],
  skills: [],
  prompt: '',
})
const session = hub.create(user, { bot: bot.id, title: '临时咨询' })
const runtime = new Runtime(store, {
  roots: [dir],
  files: { claude: 'claude' },
  run: live
    ? undefined
    : async (_file, _p, o) => {
        o.finish('answer', 'P22 · 132')
        o.usage({ input: 10, output: 3 })
      },
})
const app = appFor(hub, { runtime })
const { id } = runtime.request({
  op: 'spawn',
  directory: dir,
  id: 'local',
  agent: 'claude',
  model: model ?? '',
}) as { id: string }
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
try {
  const address = await app.listen({ host: '127.0.0.1', port: 0 })
  const page = await browser.newPage({ locale: 'zh-CN' })
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.name))
  page.setDefaultTimeout(7000)
  await page.goto(address + '/#' + session.id)
  const btn = (name: string) => page.getByRole('button', { name, exact: true })
  await page.getByLabel('个人访问密钥').fill(token)
  await btn('登录').click()
  await page.locator('.composer textarea').waitFor()
  hub.post(session, '计算 43 乘 17，只返回 P22 和乘积。')
  const waitFor = async (check: () => boolean) => {
    for (let n = 0; n < 400; n++) {
      if (check()) return
      await wait(200)
    }
    throw Error('测试超时')
  }
  await waitFor(() => !store.sessions.get(session.id)?.job)
  assert.match(store.history(session.id).at(-1)!.body, /731/)
  await btn('跟踪任务').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('任务内容').fill('不调用工具，只返回 P22 和 12 乘 11 的乘积。')
  await btn('添加任务').click()
  await dialog.locator('[title="转到开发会话"]').click()
  await dialog.getByLabel('目标开发会话').selectOption(id)
  await dialog.locator('button.primary').click()
  await page.getByText('交接草稿 · 已保存在本机，尚未执行').waitFor()
  await page.reload()
  await page.getByText('交接草稿 · 已保存在本机，尚未执行').waitFor()
  const draft = page.locator('.composer textarea')
  assert.ok((await draft.inputValue()).includes('12 乘 11'))
  await draft.press('Enter')
  await waitFor(() => !runtime.detail(id).reviewDraft && !runtime.detail(id).session.thinking)
  assert.ok(runtime.detail(id).messages.some((m) => m.role === 'agent' && m.text.includes('132')))
  await btn('智能体').click()
  await page.getByRole('button', { name: /任务交接/ }).click()
  await page.locator('.ops .record-item').first().click()
  await page.getByText('查看本轮最后答复').click()
  assert.match(await page.locator('.ops pre').innerText(), /132/)
  await page.getByLabel('核对结果').fill('乘积正确')
  await page.getByLabel('对外回复草稿').fill('已核对')
  page.once('dialog', (d) => void d.accept())
  await btn('回填并完成').click()
  await page.getByText(/ · 已回填/).waitFor()
  assert.ok(store.sessions.get(session.id)?.tasks?.[0].done)
  await page.getByRole('button', { name: /调用记录与预算/ }).click()
  await page.getByText(/今日 · 2 次/).waitFor()
  await page.getByText(/调用保护 · 全部调用/).click()
  await page.getByLabel('每日次数').fill('2')
  await btn('保存限制').click()
  await page.getByText('已更新调用保护').waitFor()
  assert.equal(store.ledger.budget('*').daily, 2)
  assert.throws(() => store.ledger.authorize('dev'), /上限/)
  // Source labels are translated, but the filter and API use the original source IDs.
  const picker = page.locator('.language-picker select')
  await btn('设置中心').click()
  await picker.selectOption('en')
  await page.keyboard.press('Escape')
  const source = page.locator('.ops select[aria-label="Source"]').first()
  const request = page.waitForRequest((r) => {
    const u = new URL(r.url())
    return u.pathname === '/api/calls' && u.searchParams.get('source') === '网页开发'
  })
  await Promise.all([request, source.selectOption({ label: 'Web coding' })])
  await btn('Settings').click()
  await picker.selectOption('zh')
  await page.keyboard.press('Escape')
  assert.equal(await page.getByLabel('消息来源', { exact: true }).first().inputValue(), '网页开发')
  assert.deepEqual(errors, [])
  console.log(
    '浏览器交接、刷新、核对、预算拦截通过',
    live ? '真实模型' : '离线替身',
    store.ledger.report('*').today,
  )
} finally {
  await browser.close()
  await app.close()
  store.db.close()
  rmSync(dir, { recursive: true, force: true })
}
