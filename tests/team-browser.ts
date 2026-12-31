// Local SQLite and HTTP only. No connectors, credentials or model workers.
import { existsSync } from 'node:fs'
import assert from 'node:assert/strict'
import { chromium, type Page } from 'playwright-core'
import { teamFixture } from './team-fixture.ts'

const f = teamFixture()
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
try {
  const url = await f.app.listen({ host: '127.0.0.1', port: 0 })
  const errors: string[] = []
  async function open(uid: string) {
    const c = await browser.newContext({
      locale: 'zh-CN',
      serviceWorkers: 'block',
      viewport: { width: 1220, height: 850 },
    })
    await c.addCookies([{ name: 'egri', value: f.store.ticket(uid), url }])
    await c.route('**/*', (r) =>
      r
        .request()
        .url()
        .startsWith(url + '/')
        ? r.continue()
        : r.abort(),
    )
    const p = await c.newPage()
    p.setDefaultTimeout(6000)
    p.on('pageerror', (e) => errors.push(e.name + ' ' + e.message.slice(0, 90)))
    await p.goto(url)
    return p
  }
  const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true })
  const owner = await open('admin')
  await button(owner, '成员权限').click()
  await owner
    .locator('.row')
    .filter({ hasText: '机器人管理员' })
    .getByRole('button', { name: '编辑' })
    .click()
  assert.equal(await owner.locator('details[open]').getByLabel('编辑知识').isChecked(), true)
  await owner.locator('details[open]').getByLabel('调整指定群规则').uncheck()
  await button(owner, '保存成员').click()
  await owner.locator('dialog').waitFor({ state: 'hidden' })
  const editor = await open(f.editor)
  const user = await open(f.one)
  await button(user, '智能体').click()
  await user.getByText('青松', { exact: true }).waitFor()
  assert.equal(await button(user, '团队资料').count(), 0)
  assert.equal(await button(editor, '成员权限').count(), 0)
  async function manage(p: Page) {
    await button(p, '智能体').click()
    await p.locator('.row').filter({ hasText: '青松' }).getByRole('button', { name: '团队资料' }).click()
    await button(p, '导入文档').waitFor()
  }
  await manage(editor)
  const policy = (p: Page) => p.getByRole('switch', { name: '发布和回滚需独立审核' })
  assert.equal(await policy(editor).count(), 0)
  await button(editor, '导入文档').click()
  await editor.locator('input[type=file]').setInputFiles({
    name: '演练说明.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from('雪松演练的地点是金陵'),
  })
  await button(editor, '保存草稿').click()
  await editor.locator('dialog summary').filter({ hasText: '演练说明.md' }).click()
  await button(editor, '提交审核').click()
  await button(editor, '需他人审核').waitFor()
  assert.ok(await button(editor, '需他人审核').isDisabled())
  await button(editor, '技能').click()
  await button(editor, '新建技能').click()
  await editor.getByLabel('技能名称').fill('服务时间')
  await editor.getByLabel('技能说明').fill('团队窗口九点开放')
  await button(editor, '保存草稿').click()
  await editor.locator('dialog summary').filter({ hasText: '服务时间' }).click()
  await button(editor, '提交审核').click()
  await button(editor, '需他人审核').waitFor()
  await manage(owner)
  await button(owner, '审核与发布').click()
  for (const name of ['演练说明.md', '服务时间']) {
    const row = owner
      .locator('dialog details')
      .filter({ hasText: name })
      .filter({ has: owner.locator('summary .badge') })
      .first()
    await row.locator('summary').click()
    await row.getByRole('button', { name: '审核通过' }).click()
    await row.getByRole('button', { name: '发布', exact: true }).click()
    await row.getByRole('button', { name: '确认发布' }).click()
    await row.getByText(/当前生效/).waitFor()
  }
  await button(user, '工作台试用').click()
  await user.locator('.chat textarea').fill('雪松演练在哪里')
  await user.locator('.chat textarea').press('Enter')
  await user
    .getByText(/雪松演练的地点是金陵/)
    .first()
    .waitFor()
  await user
    .getByText(/本轮参考/)
    .first()
    .waitFor()
  await user.locator('.chat textarea').fill('服务时间')
  await user.locator('.chat textarea').press('Enter')
  await user
    .getByText(/团队窗口九点开放/)
    .first()
    .waitFor()
  await owner.setViewportSize({ width: 390, height: 844 })
  assert.ok(await owner.locator('dialog').evaluate((el) => el.scrollWidth <= el.clientWidth + 2))
  await button(owner, '下线').click()
  await button(owner, '确认下线').click()
  await button(owner, '回滚到 v1').waitFor()
  await user.reload()
  await user.locator('.chat textarea').waitFor()
  assert.equal(await user.getByText(/团队窗口九点开放/).count(), 0)
  await button(owner, '回滚到 v1').click()
  await button(owner, '确认切换版本').click()
  await button(owner, '下线').waitFor()
  assert.equal((await f.read('admin')).assets.filter((a) => a.active).length, 2)
  assert.equal(await policy(owner).isChecked(), true)
  await policy(owner).click()
  await owner.getByText(/系统管理员可直接发布/).waitFor()
  await button(owner, '技能').click()
  await button(owner, '新建技能').click()
  await owner.getByLabel('技能名称').fill('单人指引')
  await owner.getByLabel('技能说明').fill('测试第一版')
  await button(owner, '直接发布').click()
  await owner.locator('dialog summary').filter({ hasText: '单人指引' }).click()
  await owner.getByText(/v1 · 已发布 · 当前生效/).waitFor()
  await button(owner, '修订内容').click()
  await owner.getByLabel('技能说明').fill('测试第二版')
  await button(owner, '保存草稿').click()
  await button(owner, '直接发布').click()
  await owner.getByText(/v2 · 已发布 · 当前生效/).waitFor()
  await button(owner, '回滚到 v1').click()
  await button(owner, '确认切换版本').click()
  await owner.getByText(/v1 · 已发布 · 当前生效/).waitFor()
  await policy(owner).click()
  await button(owner, '需他人审核').waitFor()
  assert.equal(await button(owner, '回滚到 v2').count(), 0)
  assert.ok(await owner.locator('dialog').evaluate((el) => el.scrollWidth <= el.clientWidth + 2))
  await button(editor, '刷新').click()
  await editor.locator('dialog summary').filter({ hasText: '单人指引' }).click()
  await button(editor, '审核通过').click()
  await button(editor, '回滚到 v2').waitFor()
  await button(owner, '刷新').click()
  await button(owner, '回滚到 v2').click()
  await button(owner, '确认切换版本').click()
  await owner.getByText(/v2 · 已发布 · 当前生效/).waitFor()
  assert.deepEqual(errors, [])
  console.log(
    'PASS Chrome · 委派与隔离 / Markdown 导入 / 双人审核 / 发布知识和技能 / 咨询 / 下线与恢复 / 管理员直发 / 策略切换 / 回滚与补审 / 390px',
  )
} finally {
  await browser.close()
  await f.close()
}
