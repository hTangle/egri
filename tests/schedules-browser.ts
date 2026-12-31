// Uses an in-memory Egri database, a temporary project and no Feishu connector.
// --live permits one read-only Codex turn for the scheduled execution.
import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { topicFixture } from './topic-fixture.ts'
import { selectCodex } from '../server/local-codex.ts'
import { execute } from '../server/runtime/execute.ts'
import type { Schedule } from '../shared.ts'

const live = process.argv.includes('--live')
const calls: string[] = []
let finish!: () => void
const gate = new Promise<void>((resolve) => {
  finish = resolve
})
const sample = '每天上午十点帮我检查最新提交'
const f = await topicFixture(async (_, p, out, signal) => {
  if (p.text === sample && !p.schedule) {
    out.finish('web', '网页轮次没有定时工具')
    return
  }
  if (p.schedule) {
    const data = p.text.startsWith('每天')
      ? { cron: '0 10 * * *', text: '检查最新提交' }
      : { at: p.text.slice(0, 16).replace(' ', 'T'), text: '不用工具，只回复 SCHEDULE-247' }
    assert.ok(!p.schedule.call({ action: 'create', quote: p.text, ...data }).error)
    // A fake native ID cannot be resumed by a real CLI for --live.
    if (!live) out.native('test')
    out.finish('line', '已处理')
    return undefined
  }
  calls.push(p.text)
  if (calls.length !== 1 || p.permission !== 'read-only' || p.directory !== directory)
    return 'unexpected turn'
  if (live) {
    const file = selectCodex(process.env.PATH ?? '', process.env.EGRI_CODEX_BIN).file
    assert.ok(file)
    return execute(file, p, out, signal)
  }
  out.native('test')
  await gate
  out.finish('line', 'SCHEDULE-247')
}, 'codex')
const { store, runtime, app, token, directory } = f
execFileSync('git', ['init', '-q', directory])
const id = (
  runtime.request({ op: 'spawn', agent: 'codex', directory, id: 'local', permission: 'read-only' }) as {
    id: string
  }
).id
const rows = () =>
  (runtime.request({ op: 'schedule', action: 'list' }) as { schedules: Schedule[] }).schedules
const base = await app.listen({ host: '127.0.0.1', port: 0 })
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
try {
  const context = await browser.newContext({ locale: 'zh-CN', timezoneId: 'Asia/Shanghai' })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.name))
  page.setDefaultTimeout(5500)
  const btn = (name: string) => page.getByRole('button', { name, exact: true }).first()
  const dialog = page.getByRole('dialog')
  const shot = async (name: string) => {
    if (process.env.EGRI_SCHEDULE_SHOTS)
      await dialog.screenshot({ path: join(process.env.EGRI_SCHEDULE_SHOTS, name + '.png') })
  }
  await page.goto(base + '/#remote/' + id)
  await page.getByLabel('个人访问密钥').fill(token)
  await btn('登录').click()
  const input = page.locator('.composer textarea')
  assert.equal((await f.request(f.enable(id))).statusCode, 200)
  await input.fill(sample)
  await input.press('Enter')
  await page.getByText('网页轮次没有定时工具').first().waitFor()
  assert.equal(rows().length, 0)
  const openList = async () => {
    await btn('定时任务').click()
    await dialog.waitFor()
    assert.equal(await dialog.getByRole('button', { name: /新建|创建并启用/ }).count(), 0)
  }
  await openList()
  await dialog.getByText(/请在本人飞书私聊/).waitFor()
  await btn('关闭').click()
  const receive = (text: string) => f.receive(f.roots[0].id, text)
  await receive(sample)
  const receipts = page.locator('.schedule-receipt').filter({ hasText: '已创建定时任务' })
  await receipts.first().waitFor()
  assert.equal(rows().length, 1)
  assert.equal(calls.length, 0)
  await receipts.first().getByRole('button', { name: '管理定时任务' }).click()
  await dialog.getByRole('button', { name: /撤销创建定时任务/ }).click()
  await dialog.getByText('还没有定时任务').waitFor()
  assert.equal(rows().length, 0)
  await btn('关闭').click()
  await receive(sample)
  await receipts.nth(1).waitFor()
  await openList()
  await dialog.getByText('检查最新提交', { exact: true }).waitFor()
  await shot('tasks')
  await btn('暂停').click()
  await btn('恢复').waitFor()
  assert.equal(rows()[0].status, 'paused')
  await btn('恢复').click()
  await btn('暂停').waitFor()
  await btn('编辑').click()
  await page.setViewportSize({ width: 390, height: 844 })
  if (!live) {
    await dialog.getByLabel('重复方式').selectOption('cron')
    await dialog.getByLabel('节假日跳过').fill('2031-01-01')
    await dialog.getByLabel('调休或额外执行').fill('2031-01-04T09:30')
    await btn('预览下次执行').click()
    await dialog.getByRole('status').filter({ hasText: 'Asia/Shanghai' }).waitFor()
    assert.equal(rows().length, 1)
  }
  await dialog.getByLabel('重复方式').selectOption('weekly')
  await dialog.getByLabel('星期').selectOption('4')
  await dialog.getByLabel('执行时间').fill('11:15')
  await shot('narrow')
  assert.ok(
    await dialog.evaluate(
      (e) =>
        e.scrollWidth <= e.clientWidth &&
        e.querySelector('form')!.scrollWidth <= e.querySelector('form')!.clientWidth,
    ),
  )
  await btn('保存并启用').click()
  await dialog.getByText('每周四 11:15').waitFor()
  assert.equal(rows()[0].timing.weekday, 4)
  page.once('dialog', (d) => d.accept())
  await btn('删除').click()
  await dialog.getByText('还没有定时任务').waitFor()
  await btn('关闭').click()
  await page.setViewportSize({ width: 1280, height: 820 })
  await btn('定时任务').click()
  await dialog.getByText('还没有定时任务').waitFor()
  await btn('关闭').click()
  const text = '不用工具，只回复 SCHEDULE-247'
  const minute = new Date(Date.now() + 8 * 3600000 + 95000).toISOString().slice(0, 16).replace('T', ' ')
  await receive(minute + ' 在本会话中定时执行一次，任务原文是「' + text + '」。')
  await receipts.nth(2).waitFor({ timeout: live ? 60000 : 5500 })
  const scheduled = rows()[0]
  assert.ok(scheduled.text.includes('SCHEDULE-247'))
  assert.equal(scheduled.next, Date.parse(minute.replace(' ', 'T') + ':00+08:00'))
  assert.equal(scheduled.timing.cadence, 'once')
  assert.deepEqual(errors, [])
  assert.equal(calls.length, 0)
  await page.close()
  if (!live) {
    store.db.prepare("UPDATE runtime_schedules SET json=json_set(json,'$.next',?)").run(Date.now() - 10)
    await runtime.schedules.tick()
    const monitor = await context.newPage()
    monitor.setDefaultTimeout(5500)
    await monitor.goto(base + '/#remote/' + id)
    const countdown = monitor.locator('.deadline-status')
    await countdown.waitFor()
    for (const width of [1280, 390]) {
      await monitor.setViewportSize({ width, height: 844 })
      assert.match(await countdown.innerText(), /若无新进展，(29|30) 分/)
      assert.ok(await countdown.isVisible())
    }
    await monitor.close()
    finish()
  }
  const until = Date.now() + (live ? 150000 : 4000)
  while (Date.now() < until && rows()[0].status === 'active') await wait(150)
  assert.deepEqual(calls, [scheduled.text])
  assert.equal(rows()[0].status, 'completed')
  assert.ok(runtime.detail(id).messages.at(-1)?.text.includes('SCHEDULE-247'))
  console.log(
    '网页禁止创建、隔离话题创建、暂停、恢复、窄屏编辑、删除、关闭标签页后单次执行、回到原会话验证通过',
    live ? '真实 Codex' : '隔离执行器',
    calls.length,
  )
} finally {
  finish()
  await browser.close()
  await f.close()
}
