// Real browser + real Claude Code. The folder dialog and office transport are local substitutes.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { Hub } from '../server/hub.ts'
import { Store, secret, key, profile } from '../server/store.ts'
import { appFor } from '../server/app.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { localProjects } from '../server/runtime/projects.ts'
import { personalAssistant } from '../server/assistant.ts'
import type { Source } from '../shared.ts'

const temp = realpathSync(mkdtempSync(join(tmpdir(), 'egri-workbench-')))
const [home, first, project] = ['state', 'sample', '真实项目'].map((p) => join(temp, p))
for (const p of [home, first, project]) mkdirSync(p)
const adminKey = secret()
const store = new Store(join(home, 'egri.sqlite'), adminKey)
const hub = new Hub(store)
hub.personal = personalAssistant
const sent: string[] = []
hub.send = async (l, text) => {
  assert.equal(l.chat, 'private')
  sent.push(text)
}
hub.saveMember(profile(store.accounts.get('admin')!), {
  ...profile(store.accounts.get('admin')!),
  ids: { feishu: 'owner' },
})
const runtime = new Runtime(store, {
  files: { claude: 'claude' },
  ...localProjects(store, realpathSync('.'), home, [first], true, async () => project),
})
const app = appFor(hub, { runtime, secure: false })
const url = await app.listen({ port: 0, host: '127.0.0.1' })
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
const event = (text: string): Source => ({
  platform: 'feishu',
  id: key(),
  sender: 'owner',
  chat: 'private',
  group: false,
  mention: false,
  text,
})
try {
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } })
  const errors: string[] = []
  const shot = async (name: string) => {
    if (process.env.EGRI_WORKBENCH_SHOTS)
      await page.screenshot({ path: join(process.env.EGRI_WORKBENCH_SHOTS, name + '.png') })
  }
  page.on('pageerror', (e) => errors.push(e.name))
  page.on('request', (req) => {
    if (req.url().includes('/api/bridge')) errors.push('unexpected 远端')
  })
  page.setDefaultTimeout(12500)
  const btn = (name: string) => page.getByRole('button', { name, exact: true })
  await page.goto(url)
  await page.getByLabel('个人访问密钥').fill(adminKey)
  await btn('登录').click()
  await btn('平台接入').click()
  await page.getByText('私聊指令', { exact: true }).waitFor()
  await btn('成员权限').click()
  await btn('添加成员').waitFor()
  await btn('会话').first().click()
  await btn('新建会话').first().click()
  await btn('添加本机目录').click()
  await page.waitForFunction(
    (p) => (document.querySelector('#work-directory') as HTMLSelectElement)?.value === p,
    project,
  )
  await btn('启动会话').click()
  const input = page.getByRole('textbox', { name: /发送消息/ })
  await input.waitFor()
  const id = page.url().split('#remote/')[1]
  assert.equal(runtime.detail(id).session.directory, project)
  const marker = 'WORK-' + key()
  await input.fill('只回复 ' + marker + '，然后写十行各十个字的短诗。请勿调用工具。')
  await btn('发送').click()
  await btn('智能体').click()
  await btn('新建智能体').click()
  await page.getByLabel('智能体名称').fill('代码问答助手')
  await page.getByLabel('平台回复状态').selectOption('draft')
  await btn('保存智能体').click()
  await btn('工作台试用').click()
  const q = page.locator('.composer textarea')
  await q.fill('分析以下代码。仅输出函数返回的数字，无需解释。function value() {return 23 * 17}')
  await btn('发送').click()
  await page.locator('.answer').getByText(/391/).first().waitFor({ timeout: 100000 })
  await btn('跟踪任务').click()
  await page.getByLabel('任务内容').fill('核对 391 的计算结果')
  await btn('添加任务').click()
  await page.getByRole('checkbox', { name: /核对 391/ }).click()
  await page.locator('dialog s').waitFor()
  await btn('关闭').click()
  await btn('创建技能').click()
  await page.getByLabel('技能名称').fill('计算结果核对')
  await page.getByLabel('技能说明').fill('当用户问核对口令，准确回答 SKILL-CHECK。')
  await btn('直接发布').click()
  await page.locator('dialog summary').filter({ hasText: '计算结果核对' }).waitFor()
  await btn('关闭').click()
  await page.getByRole('dialog').waitFor({ state: 'detached' })
  await page.reload()
  await q.fill('只输出核对口令，然后用十个字告诉我任务清单中唯一任务是否已完成。')
  await btn('发送').click()
  const answer = page.locator('.assistant').nth(1)
  await answer
    .getByText(/SKILL-CHECK/)
    .first()
    .waitFor({ timeout: 100000 })
  assert.match(await answer.innerText(), /完成|完毕|已核对/)
  assert.ok(!(await answer.innerText()).includes(marker))
  console.log('智能体实测通过，代码问答、跟踪任务、技能确认与重载后生效')
  let end = Date.now() + 120000
  while (runtime.detail(id).session.thinking && Date.now() < end) await sleep(120)
  assert.ok(runtime.detail(id).messages.some((m) => m.role === 'agent' && m.text.includes(marker)))
  const before = runtime.detail(id).messages.length
  await answer.getByRole('button', { name: '转到开发' }).click()
  await page.getByLabel('目标开发会话').selectOption(id)
  assert.match(await page.getByLabel('答复内容').inputValue(), /SKILL-CHECK/)
  await page.getByLabel('答复内容').fill('请核对计算过程')
  await shot('draft')
  await btn('放入开发草稿').click()
  await page.waitForURL(url + '/#remote/' + id)
  await page.getByRole('dialog').waitFor({ state: 'detached' })
  await input.waitFor()
  assert.equal(await input.inputValue(), '请核对计算过程')
  await page.locator('.inbox-row').filter({ hasText: '代码问答助手' }).first().click()
  await btn('任务 · 0').click()
  await page.getByLabel('任务内容').fill('记录核对结果')
  await btn('添加任务').click()
  await btn('转到开发会话').click()
  await page.getByLabel('目标开发会话').selectOption(id)
  await btn('追加到草稿').click()
  await page.waitForURL(url + '/#remote/' + id)
  await page.getByRole('dialog').waitFor({ state: 'detached' })
  await input.waitFor()
  assert.equal(await input.inputValue(), '请核对计算过程\n\n记录核对结果')
  assert.equal(runtime.detail(id).messages.length, before)
  assert.equal(runtime.detail(id).queue, undefined)
  await input.fill('')
  console.log('智能体答复和任务经编辑进入同一开发草稿，未提前执行或覆盖')
  assert.match(String(await hub.dispatch(event('!use ' + id))), /已关联/)
  assert.match(String(await hub.dispatch(event('!history'))), new RegExp(marker))
  const incoming = event('请只复述第一条消息中的英文代号，末尾加上 DONE。不要使用工具。')
  end = Date.now() + 120000
  await hub.dispatch(incoming)
  await hub.dispatch(incoming)
  await page.goto(url + '/#remote/' + id)
  await page.reload()
  await page.locator('.assistant').filter({ hasText: 'DONE' }).last().waitFor({ timeout: 120000 })
  while (runtime.detail(id).session.thinking && Date.now() < end) await sleep(120)
  assert.equal(runtime.detail(id).messages.filter((m) => m.source === 'feishu').length, 1)
  assert.equal(sent.filter((m) => m.includes(marker) && m.includes('DONE')).length, 1)
  assert.equal(runtime.detail(id).session.links[0], 'feishu')
  await input.fill(
    'Using only the shell tool, run exactly once: printf OK > reject-me.txt\nIf denied, stop immediately. No other commands, tools or retries.',
  )
  await btn('发送').click()
  end = Date.now() + 100000
  while (!runtime.approvals(id).length && Date.now() < end) {
    if (existsSync(join(project, 'reject-me.txt'))) throw Error('本机 CLI 已自动放行，无法验证审批')
    await sleep(150)
  }
  const pending = runtime.approvals(id)[0]
  assert.ok(pending?.args.includes('reject-me.txt'))
  assert.match(String(await hub.dispatch(event('!status'))), /reject-me\.txt/)
  const queue = page.locator('.follow-ups')
  await btn('排队').waitFor()
  await input.fill('仅供编辑的临时内容')
  await btn('排队').click()
  await queue.getByText('仅供编辑的临时内容').waitFor()
  const follow = event('请只输出初始英文代号并另起一行写 EGRI-NEXT，不使用任何工具。')
  assert.match(String(await hub.dispatch(follow)), /已排队/)
  await hub.dispatch(follow)
  assert.equal(runtime.detail(id).queue?.items.length, 2)
  assert.doesNotMatch(String(await hub.dispatch(event('!queue'))), /仅供编辑/)
  await queue.getByText(/EGRI-NEXT/).waitFor()
  await btn('移到队首').click()
  await queue.locator('li').first().filter({ hasText: 'EGRI-NEXT' }).waitFor()
  await shot('queue')
  await btn('暂停并编辑').click()
  await page.getByLabel('编辑排队消息').fill('编辑后再移除')
  // Simulate a slow detail refresh after the edit has already been accepted.
  let release = () => {}
  const pendingDetail = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/api/runtime', async (route) => {
    if (route.request().postDataJSON().op === 'detail') await pendingDetail
    await route.continue()
  })
  try {
    await btn('保存修改').click()
    await queue.locator('textarea').waitFor({ state: 'detached' })
    assert.ok(await btn('继续队列').isDisabled())
  } finally {
    release()
  }
  await queue.locator('.follow-text').filter({ hasText: '编辑后再移除' }).waitFor()
  await page.unroute('**/api/runtime')
  await btn('继续队列').click()
  await btn('暂停队列').waitFor()
  await queue
    .locator('li')
    .filter({ hasText: '编辑后再移除' })
    .getByRole('button', { name: '移除排队消息' })
    .click()
  await queue.getByText('编辑后再移除').waitFor({ state: 'detached' })
  assert.equal(await hub.dispatch(event('!reject ' + pending.id)), '已拒绝')
  await assert.rejects(hub.dispatch(event('!approve ' + pending.id)), /失效/)
  end = Date.now() + 90000
  while (runtime.detail(id).session.thinking && Date.now() < end) await sleep(150)
  assert.equal(runtime.detail(id).session.thinking, false)
  assert.ok(!existsSync(join(project, 'reject-me.txt')))
  assert.ok(sent.some((m) => m.includes('工具审批')))
  console.log('真实工具请求已通过模拟私聊拒绝，重复审批无效，未写入文件')
  await queue.getByText(/工具请求被拒绝/).waitFor()
  await page.setViewportSize({ width: 390, height: 860 })
  await page.reload()
  await btn('继续队列').waitFor()
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await shot('mobile')
  await btn('继续队列').click()
  await page.locator('.assistant').filter({ hasText: 'EGRI-NEXT' }).last().waitFor({ timeout: 100000 })
  end = Date.now() + 100000
  while (runtime.detail(id).session.thinking && Date.now() < end) await sleep(100)
  assert.equal(
    runtime.detail(id).messages.filter((m) => m.source === 'feishu' && m.text === follow.text).length,
    1,
  )
  assert.equal(sent.filter((text) => text.includes('EGRI-NEXT') && text.includes(marker)).length, 1)
  assert.ok(!sent.some((text) => /仅供编辑|编辑后再移除/.test(text)))
  console.log('真实审批期间网页与模拟私聊共用队列，编辑、排序、删除、拒绝暂停、移动端刷新和恢复通过')
  await btn('导航').click()
  await btn('智能体').click()
  await btn('新建智能体').waitFor()
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert.deepEqual(errors, [])
  console.log('编程与智能体共用账号，后台任务、私聊接续和去重、移动导航通过，无远端请求和真实平台投递')
} finally {
  await browser.close()
  for (const c of hub.controllers.values()) c.abort()
  app.server.closeAllConnections()
  await app.close()
  store.db.close()
  rmSync(temp, { recursive: true, force: true })
}
