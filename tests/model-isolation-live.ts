// Two real Claude Code threads in the same folder, one logged-in browser and two tabs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { appFor } from '../server/app.ts'
import { Hub } from '../server/hub.ts'
import { Store, secret } from '../server/store.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { modelPattern } from '../shared.ts'

const alt = process.env.EGRI_TEST_CLAUDE_MODEL
assert.ok(alt && modelPattern.test(alt), '请用 EGRI_TEST_CLAUDE_MODEL 指定与本机默认不同的可用模型 ID')
const path = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json')
const snapshot = () => (existsSync(path) ? readFileSync(path) : undefined)
const initial = snapshot()
function checkSettings() {
  const next = snapshot()
  assert.ok(initial ? next && initial.equals(next) : !next, 'Claude 用户配置发生变化')
}
const base = realpathSync(mkdtempSync(join(tmpdir(), 'egri-sessions-')))
const directory = join(base, 'workspace')
execFileSync('git', ['init', '-q', directory])
const token = secret()
const store = new Store(':memory:', token)
const runtime = new Runtime(store, { roots: [directory], files: { claude: 'claude' } })
const app = appFor(new Hub(store), { runtime, secure: false })
const url = await app.listen({ port: 0, host: '127.0.0.1' })
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
const ctx = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1340, height: 820 } })
const issues: string[] = []
try {
  const login = await ctx.request.post(url + '/api/login', { data: { token } })
  assert.ok(login.ok())
  async function session() {
    const { id } = runtime.request({ op: 'spawn', agent: 'claude', id: 'local', directory }) as {
      id: string
    }
    const detail = () => runtime.detail(id)
    const page = await ctx.newPage()
    page.on('pageerror', (err) => issues.push(err.name))
    page.on('response', (response) => {
      if (response.status() >= 500) issues.push(String(response.status()))
    })
    page.on('request', (r) => {
      if (r.url().includes('/api/bridge')) issues.push('bridge')
    })
    page.setDefaultTimeout(15000)
    await page.goto(url + '/#remote/' + id)
    const model = page.locator('.composer .run-model')
    await model.filter({ hasText: '默认模型' }).waitFor()
    const seed = 'X' + randomBytes(4).toString('hex')
    const send = async (first = false) => {
      const start = detail().messages.length
      await page
        .locator('.composer textarea')
        .fill(
          first
            ? '不用工具。请记住代号 ' + seed + '，只回答 OK。'
            : '不用工具。只回答第一轮我让你记住的代号。',
        )
      await page.getByRole('button', { name: '发送', exact: true }).click()
      const end = Date.now() + 90000
      while (Date.now() < end) {
        const current = detail()
        assert.ok(!current.approvals.length, '不应申请工具权限')
        if (current.messages.length > start && !current.session.thinking) break
        await delay(100)
      }
      const { messages, session, usage } = detail()
      assert.ok(!session.thinking && session.nativeId)
      assert.ok(
        messages.slice(start).some((m) => m.role === 'agent' && m.text.includes(first ? 'OK' : seed)),
        '对话回复不匹配',
      )
      assert.ok(
        usage?.claudeModel?.id && usage.claudeModel.requested === session.model,
        '未收到与本会话选择匹配的 CLI 模型报告',
      )
      await page.locator('.composer .run-model:enabled').waitFor()
      checkSettings()
      return { native: session.nativeId, id: usage.claudeModel.id }
    }
    return { page, model, detail, send }
  }
  const [a, b] = await Promise.all([session(), session()])
  const [a1, b1] = await Promise.all([a.send(true), b.send(true)])
  assert.ok(a1.native !== b1.native && a1.id === b1.id, '验证需要初始模型相同的两个独立线程')
  assert.ok(a1.id !== alt, '请选用不同于默认模型的目标 ID')
  console.log('同目录两会话初始模型一致，线程独立')
  await a.model.click()
  await a.page
    .locator('.run-popup [role="status"]')
    .filter({ hasText: '正在读取' })
    .waitFor({ state: 'hidden' })
  const choice = a.page.locator('.run-items').getByText(alt, { exact: true })
  if (await choice.count()) await choice.click()
  else {
    await a.page.locator('.run-popup-foot button').click()
    await a.page.getByLabel('自定义模型 ID', { exact: true }).fill(alt)
    await a.page.getByRole('button', { name: '应用模型' }).click()
    await a.page.getByText('已保存，下一轮生效。', { exact: true }).waitFor()
    await a.page.getByRole('button', { name: '关闭', exact: true }).click()
  }
  await a.model.filter({ hasText: alt.replace(/^gpt-/, 'GPT-') }).waitFor()
  await b.page.reload()
  await b.model.filter({ hasText: '默认模型' }).waitFor()
  assert.equal(b.detail().session.model, '')
  const [a2, b2] = await Promise.all([a.send(), b.send()])
  assert.ok(
    a2.native === a1.native && b2.native === b1.native && a2.id === alt && b2.id === b1.id,
    '切换 A 后 B 的模型或原生线程发生变化',
  )
  console.log('A 切换后，两页并发续聊，B 的默认设置和 CLI 报告保持不变')
  await b.page.reload()
  await b.model.click()
  await b.page.locator('.model-scope code').filter({ hasText: b2.id }).waitFor()
  const shot = process.env.EGRI_ISOLATION_SHOTS
  if (shot) await b.page.screenshot({ path: join(shot, 'pin-model.png') })
  const pin = b.page.getByRole('button', { name: '固定此 ID' })
  if (await pin.count()) {
    await pin.click()
    await b.model.filter({ hasText: b2.id.replace(/^gpt-/, 'GPT-') }).waitFor()
    await b.page.reload()
    await b.model.filter({ hasText: b2.id.replace(/^gpt-/, 'GPT-') }).waitFor()
    const b3 = await b.send()
    assert.ok(b3.id === b2.id && b3.native === b1.native)
    console.log('B 固定上轮 ID，刷新后续接生效')
  }
  await a.page.reload()
  await a.model.filter({ hasText: alt.replace(/^gpt-/, 'GPT-') }).waitFor()
  assert.ok(a.detail().session.model === alt)
  assert.deepEqual(issues, [])
  checkSettings()
  console.log('通过，用户 settings.json 内容未变，未请求远端')
} catch (e) {
  console.error(
    e instanceof Error
      ? [e.name, e.stack?.split('\n').find((l) => l.includes('model-isolation-live.ts:'))]
      : 'error',
  )
  process.exitCode = 1
} finally {
  await ctx.close()
  await browser.close()
  await app.close()
  store.db.close()
  rmSync(base, { recursive: true, force: true })
}
