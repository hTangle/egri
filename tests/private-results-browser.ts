// Entire transport and executor are isolated. No platform credentials are loaded.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { privateFixture, until } from './private-dispatch-fixture.ts'

let attempts = 0
const result = '核对完毕。'.repeat(600) + '最后一行·R09'
const f = await privateFixture(
  async (job) => {
    const action = job.readAccess?.dispatch
    if (!action) return { answer: '咨询回复' }
    if (job.prompt.includes('并行核对')) {
      await action.call({
        agent: 'claude',
        project: 1,
        task: 'analysis',
        reason: '核对两个独立条件',
        parallel: { focus: '退款上限', others: [{ agent: 'opencode', focus: '库存边界' }] },
      })
      return { answer: '待审批' }
    }
    await action.call({ agent: 'claude', project: 1, reason: '只需查看当前未提交差异', task: 'review' })
    return { answer: '已提议' }
  },
  async (_file, _p, out, signal) => {
    if (_p.reviewWork && _p.agent === 'claude' && ++attempts === 1) {
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      )
      return '取消'
    }
    out.finish('final', _p.reviewWork ? _p.reviewWork.focus + '已核查 · orders.ts:2' : result)
  },
)
let browser
try {
  const url = (await f.app.listen({ host: '127.0.0.1', port: 0 })).replace('127.0.0.1', 'egri.test')
  const target = f.runtime.request({
    op: 'spawn',
    agent: 'claude',
    directory: f.directory,
    id: 'local',
  }) as { id: string }
  f.submit('long', '请整理下面的说明，' + '参考材料'.repeat(480))
  await until(() => f.texts.some((x) => x.includes('未派发')))
  assert.equal(f.cards.length, 0)
  f.submit('review', '请评审 egri-playground 的未提交变更')
  await until(() => f.cards.length === 1)
  assert.equal((await f.decide(0)).toast.type, 'success')
  await until(() => f.texts.some((x) => x.includes('最后一行')))
  assert.ok(f.posts.map((p) => p.text).join('').endsWith(result))
  const beforeBatch = f.posts.length
  f.submit('batch', '请并行核对 egri-playground 已提交的源码')
  await until(() => f.cards.length === 2)
  assert.equal((await f.decide(1)).toast.type, 'success')
  await until(() => attempts === 1)
  browser = await chromium.launch({
    args: ['--host-resolver-rules=MAP egri.test 127.0.0.1', '--no-proxy-server'],
    channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
  })
  const context = await browser.newContext({ locale: 'zh-CN', serviceWorkers: 'block' })
  await context.addCookies([{ name: 'egri_native', value: f.store.ticket('admin'), url }])
  await context.route('**/*', (r) =>
    r
      .request()
      .url()
      .startsWith(url + '/')
      ? r.continue()
      : r.abort(),
  )
  const page = await context.newPage()
  page.setDefaultTimeout(5500)
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  const btn = (name: string | RegExp) =>
    page.getByRole('button', { name, exact: typeof name === 'string' }).first()
  await page.goto(url)
  assert.equal(await page.evaluate(() => window.isSecureContext), false)
  await btn('个人账号').click()
  await btn('安装应用').click()
  await page.getByText(/无法启用系统通知和离线缓存/).waitFor()
  await btn('关闭').click()
  await btn('平台接入').click()
  await btn('消息记录').click()
  await page.locator('.record-item').first().click()
  await page
    .locator('.platform-inbox')
    .getByRole('button', { name: /任务 ·/ })
    .click()
  await btn(/当前会话的开发进度/).click()
  await btn(/并行 .*退款上限/).click()
  await page.getByText('1/2 项已结束', { exact: true }).waitFor()
  await btn('取消这项分析').click()
  await btn('只重试这一项').waitFor()
  await until(() => f.posts.length === beforeBatch + 1)
  assert.match(f.posts[beforeBatch].text, /1\/2 份可用/)
  await btn('只重试这一项').click()
  await btn('查看第 1 次尝试').waitFor()
  await page.getByText('2/2 项已结束', { exact: true }).waitFor()
  assert.equal(attempts, 2)
  assert.equal(f.posts.length, beforeBatch + 1)
  await page.getByText('并行分析汇总', { exact: true }).waitFor()
  const report = page.locator('details pre').filter({ hasText: '2/2 份可用' })
  await report.waitFor()
  assert.match((await report.textContent())!, /库存边界已核查/)
  await page.setViewportSize({ width: 390, height: 844 })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await btn('全部派发').click()
  await btn(/Claude Code · 任务 #.*查看完整结果/).click()
  const full = page.locator('dialog pre').filter({ hasText: '最后一行·R09' })
  await full.waitFor()
  assert.equal(await full.textContent(), result)
  await page.setViewportSize({ width: 390, height: 844 })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await btn('关闭').click()
  await btn('编辑开发草稿').click()
  await page.getByLabel('目标开发会话').selectOption(target.id)
  await page.getByLabel(/本人任务草稿/).fill('手动核对后再发送')
  await btn('放入开发草稿').click()
  await page.locator('.composer textarea').waitFor()
  assert.equal(await page.locator('.composer textarea').inputValue(), '手动核对后再发送')
  assert.equal(f.runtime.detail(target.id).messages.length, 0)
  assert.deepEqual(errors, [])
  console.log('取消单项、单项重试、协作汇总、历史、草稿及窄屏检查通过，无真实外发')
} finally {
  await browser?.close()
  f.app.server.closeAllConnections()
  await f.cleanup()
}
