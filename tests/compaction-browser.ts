// No model calls or external messages. Real browser, isolated Runtime and SQLite store.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chromium } from 'playwright-core'
import type { Output } from '../server/runtime/protocol.ts'
import { topicFixture } from './topic-fixture.ts'

let active!: Output
let finish!: () => void
let runs = 0
let compressedWith: string | undefined
const fixture = await topicFixture(async (_, p, out) => {
  runs++
  active = out
  out.native('test-compact')
  if (p.text === '验证压缩恢复') {
    out.compact?.({ state: 'running', retries: 0 })
    out.compact?.({ state: 'failed', retries: 2, reason: '原生压缩被拒绝' })
    out.recoverCompact?.()
    out.close()
    return '原生压缩失败'
  }
  if (p.text.startsWith('工作台已恢复上下文')) {
    out.finish('resume', '检查完成')
    return undefined
  }
  if (p.text === '检查窗口' || p.text === '继续任务') {
    if (p.text === '继续任务') {
      assert.equal(p.model, undefined)
      out.compact?.({ state: 'running', retries: 0 })
      out.compact?.({ state: 'completed', retries: 0 })
    }
    out.usage({
      context: p.text === '检查窗口' ? 248000 : 13000,
      limit: 272000,
      nativeAutoCompact: { enabled: true, threshold: 239000 },
    })
    out.finish('response', p.text === '检查窗口' ? '已获取原生窗口' : '已续接原任务')
    return undefined
  }
  out.compact?.({ state: 'running', retries: 0 })
  if (p.manualCompact) {
    compressedWith = p.model
    assert.match(p.text, /^\/compact(?: |$)/)
    out.compact?.({ state: 'completed', retries: 0 })
    return undefined
  }
  out.phase?.('compacting')
  await new Promise<void>((resolve) => {
    finish = resolve
  })
  out.compact?.({ state: 'failed', retries: 1, reason: '模型明确拒绝了请求' })
  return '已停止本轮'
})
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
try {
  const id = fixture.create()
  await fixture.send(id, '检查项目构建')
  const base = await fixture.app.listen({ port: 0, host: '127.0.0.1' })
  const page = await browser.newPage({ locale: 'zh-CN' })
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.name))
  page.setDefaultTimeout(6000)
  const alternate = 'demo/summary-1214[1m]'
  await page.route('**/api/runtime', (route) =>
    route.request().postDataJSON().op === 'models'
      ? route.fulfill({ json: { models: [{ id: alternate, efforts: [] }] } })
      : route.continue(),
  )
  await page.goto(base + '/#remote/' + id)
  await page.getByLabel('个人访问密钥').fill(fixture.token)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  const card = page.locator('.compact-status')
  await card.getByText(/耗时 [1-9]\d* 秒/).waitFor()
  active.compact?.({ state: 'running', retries: 1, reason: '模型限流' })
  await card.getByText('重试 1 次').waitFor()
  await card.getByText('模型限流').waitFor()
  finish()
  await card.getByText('上下文压缩失败').waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.reload()
  await card.getByText('模型明确拒绝了请求').waitFor()
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await card.getByRole('button', { name: '选择压缩模型' }).click()
  const dialog = page.getByRole('dialog')
  const picker = dialog.getByRole('combobox', { name: '压缩模型' })
  await dialog.getByText(/可能产生额外费用/).waitFor()
  await picker.getByText('跟随主模型').waitFor()
  await picker.click()
  await dialog.getByRole('searchbox').fill('1214')
  await dialog.getByRole('option', { name: alternate }).click()
  await picker.getByText(alternate).waitFor()
  assert.equal(fixture.runtime.detail(id).session.model, '')
  assert.equal(runs, 1)
  await page.reload()
  await card.getByRole('button', { name: '选择压缩模型' }).click()
  await picker.getByText(alternate).waitFor()
  assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
  await dialog.getByRole('button', { name: '立即压缩' }).click()
  await card.getByText('上下文已压缩').waitFor()
  await card.getByText('模型 · ' + alternate).waitFor()
  assert.equal(compressedWith, alternate)
  assert.equal(runs, 2)
  assert.equal(fixture.runtime.detail(id).session.model, '')
  assert.equal(fixture.runtime.detail(id).session.nativeId, 'test-compact')
  await fixture.send(id, '检查窗口')
  await page.getByText('已获取原生窗口', { exact: true }).waitFor()
  await page.getByRole('button', { name: '查看 Token 用量与上下文' }).click()
  await page.getByText('239,000 tokens', { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  const input = page.locator('.composer textarea')
  await input.fill('继续任务')
  await input.press('Enter')
  await page.getByText('已续接原任务', { exact: true }).waitFor()
  await card.getByText('上下文已压缩').waitFor()
  assert.equal(await card.getByText('模型 · ' + alternate).count(), 0)
  assert.equal(runs, 4)
  assert.equal(fixture.runtime.detail(id).session.model, '')
  await fixture.send(id, '验证压缩恢复')
  await card.getByText('主模型已续接').waitFor()
  await page.reload()
  await card.getByText(/重试 2 次。原生压缩被拒绝/).waitFor()
  await card.getByText('模型 · ' + alternate).waitFor()
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await card.getByText('带摘要新建会话').click()
  await page.getByText(/交接草稿.*尚未执行/).waitFor()
  assert.ok(!page.url().endsWith(id))
  await page.reload()
  const area = page.locator('.composer textarea')
  await page.getByText(/交接草稿.*尚未执行/).waitFor()
  assert.match(await area.inputValue(), /检查项目构建/)
  assert.ok(await area.isEditable())
  assert.equal(runs, 7)
  assert.deepEqual(errors, [])
  console.log('压缩进度、手机选模、刷新、立即压缩、原生阈值、原生自动压缩、主模型隔离和交接草稿通过')
} finally {
  finish?.()
  await browser.close()
  await fixture.close()
}
