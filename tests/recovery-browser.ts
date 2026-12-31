// Local runtime and browser only. The test never contacts a model or an office platform.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { setImmediate as tick } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { topicFixture } from './topic-fixture.ts'
import type { Output } from '../server/runtime/protocol.ts'

let executions = 0
let active: Output
const f = await topicFixture(async (_, p, out, signal) => {
  executions++
  if (p.text === '模拟中断') {
    active = out
    out.phase?.('waiting')
    return new Promise((resolve) => signal.addEventListener('abort', () => resolve('中断')))
  }
  out.native('claude-test')
  out.usage({ input: 0, output: 0 })
})
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
try {
  const missing = f.create()
  const interrupted = f.create()
  await f.send(missing, '请继续检查上一步的问题')
  assert.equal(f.runtime.detail(missing).missingReply, true)
  const url = await f.app.listen({ host: '127.0.0.1', port: 0 })
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1680, height: 940 } })
  page.setDefaultTimeout(5000)
  const btn = (name: string) => page.getByRole('button', { name, exact: true })
  const draft = page.locator('.composer textarea')
  const check = async (message: string) => {
    const notice = page.getByText(message, { exact: false })
    await notice.waitFor()
    const box = (await page.locator('.composer').boundingBox())!
    const label = (await notice.boundingBox())!
    assert.ok(Math.abs(label.x - box.x) <= 1, '提示和输入框左边缘须对齐 ' + JSON.stringify({ label, box }))
    assert.ok(label.y + label.height <= box.y && label.x + label.width <= box.x + box.width + 1)
    const buttons = notice.locator('..').getByRole('button')
    for (const action of await buttons.all()) {
      const b = (await action.boundingBox())!
      assert.ok(b.x >= box.x && b.x + b.width <= box.x + box.width + 1 && b.y + b.height <= box.y)
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  }
  const hint = '上一条消息没有收到 Claude 的回复'
  await page.goto(url + '/#remote/' + missing)
  await page.getByLabel('个人访问密钥').fill(f.token)
  await btn('登录').click()
  await btn('放回输入框').waitFor()
  await check(hint)
  await btn('放回输入框').click()
  assert.equal(await draft.inputValue(), '请继续检查上一步的问题')
  await check(hint)
  await page.getByTitle('收起会话列表').click()
  await page.locator('.inbox').waitFor({ state: 'hidden' })
  await check(hint)
  await page.setViewportSize({ width: 390, height: 844 })
  await check(hint)
  await f.send(interrupted, '模拟中断')
  await page.goto(url + '/#remote/' + interrupted)
  const progress = page.locator('.run-progress')
  await progress.filter({ hasText: '等待模型响应' }).waitFor()
  await page.locator('.deadline-status').filter({ hasText: '若无新进展' }).waitFor()
  await progress.filter({ hasText: /本轮 [1-9]\d* 秒/ }).waitFor()
  assert.ok((await progress.textContent())?.includes('暂无工具调用记录'))
  active!.phase?.('throttled')
  await progress.filter({ hasText: '模型限流，正在重试' }).waitFor()
  await page.reload()
  await progress.filter({ hasText: '模型限流，正在重试' }).waitFor()
  assert.equal(await page.locator('.step-group').count(), 0)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await f.runtime.request({ op: 'action', id: interrupted, action: 'abort' })
  await tick()
  assert.equal(f.runtime.detail(interrupted).interrupted, true)
  await page.getByText(/没有保存的正文或工具调用记录/).waitFor()
  assert.equal(await progress.count(), 0)
  await btn('起草续接指令').waitFor()
  await check('文件或在线文档可能已有改动')
  await btn('起草续接指令').click()
  assert.match(await draft.inputValue(), /请先只读核对/)
  assert.equal(executions, 2)
  const toolTurn = f.create()
  await f.send(toolTurn, '模拟中断')
  await page.goto(url + '/#remote/' + toolTurn)
  await progress.filter({ hasText: '等待模型响应' }).waitFor()
  active!.step('read', { name: 'Read', status: 'completed', output: 'details-not-for-the-draft' })
  active!.background!(2)
  active!.step('edit', { name: 'Edit', input: { path: '/private/internal-only' } })
  await f.runtime.request({ op: 'action', id: toolTurn, action: 'abort' })
  await page.reload()
  await page
    .getByText(/2 个后台任务结果未确认/)
    .first()
    .waitFor()
  await page.getByText('查看恢复检查清单').click()
  const list = page.locator('.recovery-steps')
  await list.getByText('Edit · 结果未知').waitFor()
  await list.getByText('Read · 已完成').waitFor()
  await btn('起草续接指令').click()
  const text = await draft.inputValue()
  assert.match(text, /2 个后台任务结果未确认/)
  assert.match(text, /Edit（结果未知）/)
  assert.doesNotMatch(text, /internal-only|details-not-for-the-draft/)
  assert.equal(executions, 3)
  console.log('未回复和中断提示与输入框对齐，侧栏收起、窄屏换行和草稿恢复通过，未自动重发。')
} finally {
  await browser.close()
  await f.close()
}
