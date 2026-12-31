// Browser regression with a local catalog and isolated assistant. No live account or delivery.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { topicFixture } from './topic-fixture.ts'

const f = await topicFixture()
const calls: (string | undefined)[] = []
f.hub.personal = async (job) => {
  calls.push(job.botModel)
  return { answer: '测试答复' }
}
let reads = 0
f.hub.personalModels = async () => {
  reads++
  return {
    models: [
      { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6', configured: true, efforts: [] },
      { id: 'claude-opus-4-6', label: 'Opus 4.6', configured: true, efforts: [] },
      { id: 'haiku', aliasFor: 'claude-haiku-4-5', efforts: [] },
    ],
  }
}
const url = await f.app.listen({ port: 0, host: '127.0.0.1' })
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
try {
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 900 } })
  page.setDefaultTimeout(6000)
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.name))
  const btn = (name: string) => page.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog')
  const choose = dialog.getByRole('combobox', { name: '默认模型', exact: true })
  const filter = dialog.getByRole('searchbox', { name: '搜索模型' })
  const save = async () => {
    await btn('保存智能体').click()
    await dialog.waitFor({ state: 'hidden' })
  }
  const shot = async (name: string) => {
    if (process.env.EGRI_MODEL_SHOTS)
      await dialog.screenshot({
        path: join(process.env.EGRI_MODEL_SHOTS, name + '.png'),
        animations: 'disabled',
      })
  }
  await page.goto(url)
  await page.getByLabel('个人访问密钥').fill(f.token)
  await btn('登录').click()
  await btn('智能体').click()
  await btn('新建智能体').click()
  await dialog.getByLabel('智能体名称').fill('研发答疑助手')
  await dialog.getByLabel('工作台头像').fill('🦊')
  await dialog.getByLabel('咨询上下文').selectOption('short')
  await choose.click()
  await dialog.getByRole('option', { name: /Sonnet 4.6/ }).waitFor()
  await shot('bot-models')
  assert.ok(await filter.evaluate((el) => el === document.activeElement))
  await filter.fill('CLAUDE  4-6')
  const rows = dialog.getByRole('listbox').getByRole('option')
  assert.equal(await rows.count(), 2)
  await filter.press('ArrowDown')
  assert.equal(await filter.getAttribute('aria-activedescendant'), await rows.last().getAttribute('id'))
  await filter.press('Enter')
  assert.equal(await choose.getAttribute('value'), 'claude-opus-4-6')
  assert.ok(await dialog.isVisible())
  assert.equal(await filter.count(), 0)
  await btn('技能').click()
  await btn('基础配置').click()
  assert.match(await choose.innerText(), /claude-opus-4-6/)
  await save()
  const { id } = f.store.bots.all().find((b) => b.name === '研发答疑助手')!
  assert.equal(f.store.bots.get(id)?.model, 'claude-opus-4-6')
  assert.equal(f.store.bots.get(id)?.defaultGroupRule?.activity, 'mention')
  assert.equal(f.store.bots.get(id)?.avatar, '🦊')
  assert.equal(f.store.bots.get(id)?.context, 'short')
  await page.reload()
  await btn('智能体').click()
  await page
    .getByRole('button', { name: /^默认模型/ })
    .first()
    .click()
  assert.match(await choose.innerText(), /claude-opus-4-6/)
  await btn('刷新模型列表').click()
  await choose.click()
  await filter.fill('claude-sonnet-4-6')
  await filter.press('Enter')
  assert.ok(reads >= 2)
  await save()
  await btn('工作台试用').click()
  await page.locator('.composer textarea').fill('测试')
  await btn('发送').click()
  await page.getByText('测试答复', { exact: true }).first().waitFor()
  assert.deepEqual(calls, ['claude-sonnet-4-6'])
  const sessionModel = page.getByRole('button', { name: /^选择会话模型/ })
  await sessionModel.click()
  await page
    .locator('.run-popup')
    .getByRole('option', { name: /Opus 4.6/ })
    .click()
  await sessionModel.filter({ hasText: 'claude-opus-4-6' }).waitFor()
  await page.reload()
  await sessionModel.filter({ hasText: 'claude-opus-4-6' }).waitFor()
  await page.locator('.composer textarea').fill('换模型')
  await btn('发送').click()
  await page.getByText('测试答复', { exact: true }).nth(1).waitFor()
  assert.deepEqual(calls, ['claude-sonnet-4-6', 'claude-opus-4-6'])
  assert.equal(f.store.bots.get(id)?.model, 'claude-sonnet-4-6')
  await sessionModel.click()
  await page.getByRole('option', { name: /跟随智能体默认/ }).click()
  await sessionModel.filter({ hasText: 'claude-sonnet-4-6' }).waitFor()
  await btn('新建会话').first().click()
  await btn('智能体会话').click()
  await dialog.getByLabel('选择智能体').selectOption(id)
  await dialog.getByRole('combobox', { name: '会话模型' }).click()
  await filter.fill('custom/web-only')
  await dialog.getByRole('option', { name: /使用自定义 ID/ }).click()
  await btn('创建会话').click()
  await sessionModel.filter({ hasText: 'custom/web-only' }).waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await sessionModel.click()
  await page.getByRole('option', { name: /Sonnet 4.6/ }).waitFor()
  assert.ok(
    await page.locator('.run-popup').evaluate((el) => el.getBoundingClientRect().right <= innerWidth),
  )
  await page.getByRole('searchbox', { name: '搜索模型' }).press('Escape')
  await page.setViewportSize({ width: 1280, height: 900 })
  await btn('智能体').click()
  await btn('配置').click()
  await page.setViewportSize({ width: 390, height: 844 })
  await choose.click()
  await filter.fill('custom/assistant-v1')
  await dialog.getByRole('option', { name: /使用自定义 ID/ }).click()
  await save()
  assert.equal(f.store.bots.get(id)?.model, 'custom/assistant-v1')
  await btn('配置').click()
  await choose.click()
  await shot('bot-models-mobile')
  assert.ok(
    await dialog.evaluate(
      (d) =>
        d.scrollWidth <= d.clientWidth &&
        d.querySelector('form')!.scrollWidth <= d.querySelector('form')!.clientWidth,
    ),
  )
  await dialog.getByRole('option', { name: '跟随 Claude Code 默认' }).click()
  await save()
  assert.equal(f.store.bots.get(id)?.model, undefined)
  assert.equal(f.store.bots.get(id)?.defaultGroupRule?.activity, 'mention')
  await btn('新建智能体').click()
  const groupSwitch = dialog.getByRole('switch', { name: '默认响应群内 @' })
  await btn('群规则').click()
  assert.ok(await groupSwitch.isChecked())
  await groupSwitch.click()
  await btn('基础配置').click()
  await choose.click()
  assert.equal(await filter.inputValue(), '')
  await filter.fill('HAIKU 4-5')
  await dialog.getByRole('option', { name: /haiku.*指向/ }).click()
  await dialog.getByRole('combobox', { name: '后端', exact: true }).selectOption('faq')
  assert.equal(await choose.count(), 0)
  await btn('群规则').click()
  assert.equal(
    await dialog.getByRole('combobox', { name: '默认活跃程度', exact: true }).inputValue(),
    'quiet',
  )
  await btn('基础配置').click()
  await dialog.getByRole('combobox', { name: '后端', exact: true }).selectOption('personal')
  assert.equal(await choose.innerText(), '跟随 Claude Code 默认')
  await btn('群规则').click()
  assert.ok(!(await groupSwitch.isChecked()))
  await btn('关闭').click()
  await btn('配置').click()
  f.hub.saveBot(f.admin, { ...f.store.bots.get(id)!, model: 'haiku' })
  await dialog
    .getByRole('alert')
    .filter({ hasText: /模型已更新/ })
    .waitFor()
  assert.ok(await btn('保存智能体').isDisabled())
  await btn('关闭').click()
  await page.setViewportSize({ width: 1280, height: 900 })
  await btn('平台接入').click()
  await btn('管理飞书').click()
  await dialog.getByLabel('消息处理 Agent', { exact: true }).selectOption('direct/personal')
  await choose.click()
  await dialog.locator('button[value="claude-opus-4-6"]').click()
  await dialog.getByRole('button', { name: /^(保存并断开|仅保存)$/ }).click()
  await dialog.waitFor({ state: 'hidden' })
  const botId = f.hub.platformBots.feishu!
  assert.equal(f.store.bots.get(botId)?.model, 'claude-opus-4-6')
  await page
    .getByRole('button', { name: /^默认模型/ })
    .first()
    .click()
  assert.match(await choose.innerText(), /claude-opus-4-6/)
  await btn('关闭').click()
  assert.deepEqual(errors, [])
  assert.equal(f.main.length, 0)
  console.log(
    '浏览器验证通过：模型目录、名称和 ID 搜索、刷新、保存、重新加载、工作台试用、自定义、恢复默认、后端切换、手机宽度、并发编辑保护和飞书接入入口。',
  )
} finally {
  await browser.close()
  await f.close()
}
