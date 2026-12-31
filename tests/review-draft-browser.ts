import { chromium } from 'playwright-core'
import { existsSync } from 'node:fs'
import { topicFixture } from './topic-fixture.ts'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
const f = await topicFixture()
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
try {
  f.hub.personal = async () => ({ answer: 'fixture' })
  const bot = f.hub.saveBot(f.admin, {
    id: '',
    name: '测试',
    enabled: true,
    backend: 'personal',
    prompt: '',
    rules: [],
    defaultGroupRule: { activity: 'mention', reply: 'thread' },
    users: [],
    skills: [],
  })
  f.hub.platformBots.feishu = bot.id
  const id = f.create()
  const request = {
    ...f.event('om_root', '!write 测试写入'),
    group: true,
    chat: 'team',
    mention: true,
  }
  assert.match((await f.hub.dispatch({ ...request, sender: 'guest', id: 'guest' }))!, /管理员/)
  assert.equal(f.store.groupRequests.all().length, 0)
  await f.hub.dispatch(request)
  await tick()
  assert.equal(f.store.groupRequests.all().length, 1)
  const url = await f.app.listen({ host: '127.0.0.1', port: 0 })
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1350, height: 890 } })
  page.setDefaultTimeout(6500)
  await page.goto(url + '/#remote/' + id)
  const btn = (name: string) => page.getByRole('button', { name, exact: true })
  await page.getByLabel('个人访问密钥').fill(f.token)
  await btn('登录').click()
  await btn('平台接入').click()
  await page.getByRole('button', { name: /群写入申请/ }).click()
  await btn('审核申请').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox', { name: '申请内容' }).fill('审核后的测试草稿')
  await dialog.getByLabel('目标开发会话').selectOption(id)
  await btn('批准并转为草稿').click()
  const draft = page.locator('.composer textarea')
  await dialog.waitFor({ state: 'hidden' })

  const value = (text: string) =>
    page.waitForFunction(
      (expect) => document.querySelector<HTMLTextAreaElement>('.composer textarea')?.value === expect,
      text,
    )
  await value('审核后的测试草稿')
  assert.equal(f.store.groupRequests.all().length, 0)
  await page.reload()
  await value('审核后的测试草稿')
  await draft.fill('保存后再确认')
  await btn('保存修改').click()
  await page.getByText('群写入草稿 · 已保存在本机，尚未执行').waitFor()
  await page.reload()
  await value('保存后再确认')
  assert.equal(f.calls.length, 0)
  const revision = f.runtime.detail(id).reviewDraft!.revision
  await draft.press('Enter')
  await page.getByText('答复 保存后再确认', { exact: true }).waitFor()
  assert.equal(f.runtime.detail(id).reviewDraft, undefined)
  const stale = await f.request({ op: 'send', id, text: '保存后再确认', reviewRevision: revision })
  assert.equal(stale.statusCode, 409)
  await page.reload()
  await value('')
  assert.equal(f.calls.length, 1)
  assert.deepEqual(f.roots, [])
  console.log('群写入草稿刷新恢复、保存修改、手动发送和防重通过')
} finally {
  await browser.close()
  await f.close()
}
