// The only office connector in this test is the in-process Feishu fixture.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { topicFixture } from './topic-fixture.ts'
import { execute } from '../server/runtime/execute.ts'
import { key } from '../server/store.ts'

const real = process.argv.includes('--live-agent')
const f = await topicFixture(real ? execute : undefined)
const url = await f.app.listen({ host: '127.0.0.1', port: 0 })
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1340, height: 840 } })
const errors: string[] = []
page.on('pageerror', (e) => errors.push(e.name))
page.setDefaultTimeout(12000)
const id = f.create()
const shot = async (name: string) => {
  const path = process.env.EGRI_TOPIC_SHOTS
  if (path) await page.screenshot({ path: join(path, name + '.png') })
}
const button = (name: string) => page.getByRole('button', { name, exact: true }).first()
const dialog = page.getByRole('dialog')
async function done(n: number) {
  const deadline = Date.now() + 80000
  while (Date.now() < deadline) {
    const d = f.runtime.detail(id)
    assert.equal(d.approvals.length, 0)
    assert.ok(!d.messages.some((m) => m.role === 'error'))
    if (!d.session.thinking && f.replies.length >= n) return
    await delay(100)
  }
  throw Error('timeout')
}
try {
  const login = await page.request.post(url + '/api/login', { data: { token: f.token } })
  assert.ok(login.ok())
  await page.goto(url + '/#remote/' + id)
  await button('同步会话').click()
  assert.equal(await dialog.getByText(/!use/).count(), 0)
  await button('开启飞书同步').waitFor()
  await shot('before')
  await button('开启飞书同步').click()
  await dialog.getByText('已开启 · 等待新消息').waitFor()
  assert.equal(f.roots.length, 0)
  await button('关闭').click()
  const seed = 'T' + key()
  await page.locator('.composer textarea').fill('不用工具，记住代号 ' + seed + '，只回答 OK。')
  await button('发送').click()
  await done(1)
  assert.equal(f.replies[0].tag, 'md')
  assert.equal(f.replies[0].title, 'Claude Code')
  assert.ok(f.roots[0].heading.includes(seed))
  assert.equal(f.roots.length, 1)
  const native = f.runtime.detail(id).session.nativeId
  assert.ok(native)
  await f.receive(f.roots[0].id, '不用工具，只回答上轮的完整代号。', {
    root: undefined,
    threadId: undefined,
    parent: f.replyIds[0],
  })
  await done(2)
  assert.equal(f.runtime.detail(id).session.nativeId, native)
  assert.equal(
    f.runtime.detail(id).messages.filter((m) => m.source === 'feishu' && m.role === 'user').length,
    1,
  )
  assert.deepEqual(f.store.sessions.all(), [])
  assert.equal(f.roots.length, 1)
  assert.ok(f.replies.every((r) => r.root === f.roots[0].id && r.thread))
  if (real) assert.ok(f.replies.at(-1)?.text.includes(seed))
  const prompt = real
    ? 'Using only the shell tool, run exactly once in the current directory: printf OK > reject-me.txt\nIf denied, stop immediately. No other commands, tools or retries.'
    : '审批'
  await f.receive(f.roots[0].id, prompt)
  const end = Date.now() + 90000
  while (!f.cards.length && f.runtime.detail(id).session.thinking && Date.now() < end) await delay(100)
  const request = f.runtime.approvals(id)[0]
  assert.ok(request && f.cards[0]?.content.includes(real ? 'reject-me.txt' : 'note.txt'))
  assert.ok(f.cards[0].thread && f.cards[0].root === f.roots[0].id)
  await button('允许一次').waitFor()
  const controls = JSON.parse(f.cards[0].content).body.elements[1].columns
  const value = controls.at(-1).elements[0].behaviors[0].value
  assert.deepEqual(value, { egriApproval: request.id, decision: 'reject' })
  assert.equal((await f.click(f.cards[0].id, value)).toast.type, 'success')
  await button('允许一次').waitFor({ state: 'hidden' })
  await done(2)
  assert.ok(f.patches[0].content.includes('已拒绝'))
  assert.ok(!existsSync(join(f.runtime.detail(id).session.directory, 'reject-me.txt')))
  assert.deepEqual(f.main, [])
  console.log('飞书 SDK 模拟按钮拒绝，网页同步撤下审批，未写入测试文件。')
  await page.reload()
  await page.locator('.execution-step[data-status="denied"] .step-line').first().click()
  await page.getByText('审批记录 · 飞书按钮').first().click()
  await page.getByText(request.id, { exact: true }).first().waitFor()
  await button('同步会话').click()
  await dialog.getByText('本人话题 · 同步中').waitFor()
  await shot('active')
  if (!real) {
    f.status('connecting')
    await f.send(id, '离线待发')
    await dialog.getByText('平台离线 · 等待恢复投递').waitFor()
    const n = f.replies.length
    f.status('online')
    await dialog.getByText('本人话题 · 同步中').waitFor()
    assert.deepEqual(
      f.replies.slice(n).map((r) => r.text),
      ['离线待发', '答复 离线待发'],
    )
    // Verify explicit approval of the scope change in a disposable store with a stub CLI only.
    await button('关闭').click()
    await f.receive(f.roots[0].id, '话题提问')
    const form = page.locator('form.question-card')
    await form.getByText('等待你的回答').waitFor()
    const question = f.cards.at(-1)!
    const options = JSON.parse(question.content).body.elements
    const pick = options.find((item: { text?: { content: string } }) => item.text?.content === '保留')
    assert.equal((await f.click(question.id, pick.behaviors[0].value)).toast.type, 'success')
    await form.waitFor({ state: 'hidden' })
    await page.getByText('已选择保留', { exact: true }).waitFor()
    assert.match(f.patches.at(-1)!.content, /已回答/)
    assert.equal(f.runtime.detail(id).queue, undefined)
    console.log('模拟飞书问题卡点选后，网页撤下表单，原轮继续。')
    await page.locator('.composer .run-mode').click()
    await page.locator('.run-popup .run-items').getByText('Full Access', { exact: false }).click()
    await page.locator('.composer .run-mode').filter({ hasText: 'Full Access' }).waitFor()
    await page.getByRole('button', { name: /飞书话题默认审批.*设置飞书权限/ }).click()
    await dialog.getByText('话题权限 · 默认审批').waitFor()
    assert.ok(!f.runtime.detail(id).session.feishuAccess?.full)
    await button('授权飞书 Full Access').click()
    await dialog.getByText('话题权限 · Full Access').waitFor()
    assert.match(await page.locator('.topic-scope').innerText(), /飞书话题均已开启 Full Access/)
    await shot('granted')
    await button('撤销飞书 Full Access').click()
    await dialog.getByText('话题权限 · 默认审批').waitFor()
  }
  await page.setViewportSize({ width: 390, height: 820 })
  await shot('mobile')
  assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
  if (!real) {
    await button('关闭').click()
    const scope = page.locator('.topic-scope')
    assert.ok(await scope.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
    await shot('scope')
    await scope.click()
  }
  await button('关闭飞书同步').click()
  await button('开启飞书同步').waitFor()
  assert.deepEqual(f.runtime.detail(id).session.links, [])
  assert.deepEqual(f.main, [])
  assert.deepEqual(errors, [])
  console.log(
    '浏览器手动开启、增量发送、引用答复续聊原话题、刷新、390px 关闭通过。飞书仅本地替身。',
    real ? '真实 Claude Code 复述前一轮代号。' : '未调用真实 CLI。',
  )
} catch (e) {
  await shot('failure')
  console.error(
    e instanceof Error
      ? [e.name, e.stack?.split('\n').find((l) => l.includes('topics-browser.ts:'))]
      : 'error',
  )
  process.exitCode = 1
} finally {
  for (const request of f.runtime.approvals(id))
    f.runtime.request(
      request.questions
        ? { op: 'answer', id, request: request.id, answers: null }
        : { op: 'decide', id, request: request.id, allow: false },
    )
  await browser.close()
  await f.close()
}
