import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { skillFixture } from './group-skills-fixture.ts'
import { groupSkillTurn } from '../server/group-skill-grants.ts'
const f = skillFixture()
const browser = await chromium.launch({ channel: 'chrome' })
try {
  f.create('birch-handbook', 'body-private')
  f.create('birch-manual', 'manual-private', '.agents')
  f.create('other-skill', 'other-private', '.codex', '其他用途')
  f.create('check-release', 'private', '.claude', '核对发布版本和构建信息。'.repeat(25))
  for (let i = 0; i < 34; i++) f.create('sample-' + i + '-' + 'long-name-'.repeat(7), 'private')
  await f.defaults('skill', ['oc_red'])
  const url = await f.app.listen({ host: '127.0.0.1', port: 0 })
  const ctx = await browser.newContext({
    locale: 'zh-CN',
    serviceWorkers: 'block',
    viewport: { width: 1640, height: 1029 },
  })
  await ctx.addCookies([{ name: 'egri', url, value: f.cookies().egri }])
  await ctx.route('**/*', (r) =>
    r
      .request()
      .url()
      .startsWith(url + '/')
      ? r.continue()
      : r.abort(),
  )
  const p = await ctx.newPage()
  const errors: string[] = []
  p.on('pageerror', (e) => errors.push(e.message))
  p.setDefaultTimeout(6000)
  const button = (name: string) => p.getByRole('button', { name, exact: true })
  const open = async () => {
    await button('智能体').click()
    await button('知识库与技能').click()
    await button('本机 Skills').click()
  }
  const panel = p.getByRole('region', { name: '本机技能授权' })
  const total = (n: number) => button('已授权 ' + n).waitFor()
  const cards = panel.locator('.skill-card')
  const grid = panel.locator('.skill-scroll')
  const selectAll = p.getByLabel('全选当前结果')
  const check = (name: string) => p.getByLabel('选择本机技能 ' + name)
  const names = async (chat: string) => [
    ...((await groupSkillTurn(f.store, f.home, f.bot, chat, () => true))?.skills.keys() ?? []),
  ]
  const fits = async () => {
    const overflow = await p
      .locator('dialog[open],.local-catalog,.skill-library,.skill-scroll,.skill-card,.skill-actions')
      .evaluateAll((nodes) =>
        nodes.filter((el) => el.scrollWidth > el.clientWidth + 2).map((el) => el.className),
      )
    assert.deepEqual(overflow, [])
  }
  await p.goto(url)
  await open()
  await button('全部 38').waitFor()
  assert.equal(await cards.count(), 38)
  await p.locator('dialog.asset-drawer').evaluate(async (el) => {
    await Promise.all(el.getAnimations().map((a) => a.finished))
  })
  const bounds = await p.locator('dialog.asset-drawer').boundingBox()
  assert.ok(
    bounds && bounds.y === 0 && bounds.height === 1029 && bounds.x > 0 && bounds.x + bounds.width === 1640,
  )
  const visible = await grid.evaluate((el) => {
    const rect = el.getBoundingClientRect()
    return [...el.querySelectorAll('article')].filter(
      (card) => card.getBoundingClientRect().bottom <= rect.bottom,
    ).length
  })
  assert.ok(visible >= 9)
  await fits()
  const search = p.getByLabel('搜索本机技能')
  const top = await search.boundingBox()
  const footer = await selectAll.boundingBox()
  await cards.last().scrollIntoViewIfNeeded()
  assert.ok(await grid.evaluate((el) => el.scrollTop > 0))
  assert.deepEqual(await search.boundingBox(), top)
  assert.deepEqual(await selectAll.boundingBox(), footer)
  const offset = await grid.evaluate((el) => el.scrollTop)
  const catalog = p.waitForResponse((res) => res.url().includes('/api/team/local-skills?'))
  await button('重新扫描').click()
  await catalog
  await button('全部 38').waitFor()
  assert.equal(await grid.evaluate((el) => el.scrollTop), offset)
  await button('展开说明 check-release').click()
  assert.ok(await panel.locator('.expanded').evaluate((el) => el.clientHeight > 80))
  await button('收起说明 check-release').click()
  await button('设置范围').click()
  assert.ok(await panel.getByLabel('默认对所有已启用的群开放').isChecked())
  await p.keyboard.press('Escape')
  await panel.locator('dialog').waitFor({ state: 'detached' })
  assert.ok(await panel.isVisible())
  await button('设置范围').click()
  await panel.getByLabel('排除群 · oc_blue').check()
  await button('保存默认范围').click()
  await panel.getByText(/默认排除 2 个群/).waitFor()
  await button('设置范围').click()
  await panel.getByLabel('排除群 · oc_blue').uncheck()
  await button('保存默认范围').click()
  await panel.getByText(/默认排除 1 个群/).waitFor()
  await button('需处理 0').click()
  await button('清除筛选').click()
  await check('birch-manual').check()
  assert.ok(await selectAll.evaluate((el) => (el as HTMLInputElement).indeterminate))
  await button('未授权 38').click()
  assert.ok(await button('批量授权（0）').isDisabled())
  await button('全部 38').click()
  await p.getByLabel('搜索本机技能').fill('birch')
  await selectAll.check()
  await button('本次授权额外排除群').click()
  await panel.getByLabel('飞书群 ID').fill('oc_hidden')
  assert.ok(await button('完成').isDisabled())
  await panel.getByRole('button', { name: '排除群', exact: true }).click()
  await button('完成').click()
  await button('批量授权（2）').click()
  await total(2)
  assert.deepEqual(await names('oc_new'), ['birch-handbook', 'birch-manual'])
  assert.deepEqual(await names('oc_red'), [])
  assert.deepEqual(await names('oc_hidden'), [])
  assert.doesNotMatch(await panel.innerText(), /body-private|manual-private/)
  await fits()
  await p.setViewportSize({ width: 390, height: 844 })
  await fits()
  await button('设置排除群 birch-handbook').click()
  assert.ok(await panel.getByLabel('排除群 · oc_red').isDisabled())
  await panel.getByLabel('排除群 · oc_blue').check()
  await fits()
  await button('保存排除名单').click()
  await panel.getByText('排除群（2）').waitFor()
  assert.deepEqual(await names('oc_blue'), ['birch-manual'])
  f.create('birch-handbook', 'changed')
  await button('重新扫描').click()
  await panel.getByText('需重新授权', { exact: true }).waitFor()
  await total(1)
  await button('需处理 1').click()
  assert.equal(await cards.count(), 1)
  await button('全部 2').click()
  await check('birch-handbook').check()
  await button('批量授权（1）').click()
  await total(2)
  assert.deepEqual(await names('oc_blue'), ['birch-manual'])
  await p.getByLabel('全选当前结果').check()
  await button('撤销授权（2）').click()
  await button('未授权 2').waitFor()
  assert.deepEqual(await names('oc_new'), [])
  await search.fill('')
  await selectAll.check()
  for (const [width, height] of [
    [320, 568],
    [812, 375],
    [820, 960],
    [1200, 810],
  ]) {
    await p.setViewportSize({ width, height })
    await fits()
    assert.ok(await grid.evaluate((el) => el.clientHeight >= 120))
    const submit = await button('批量授权（38）').boundingBox()
    assert.ok(submit && submit.y + submit.height <= height)
  }
  await button('文字技能').click()
  assert.ok(await button('新建技能').isVisible())
  await button('本机 Skills').click()
  await button('全部 38').waitFor()
  assert.ok(await button('批量授权（0）').isDisabled())
  await p.keyboard.press('Escape')
  await panel.waitFor({ state: 'detached' })
  assert.deepEqual(errors, [])
  console.log(
    'PASS Chrome · 38 项技能、全高抽屉、卡片与固定操作栏、筛选、批量授权、群排除、重新授权、撤销、320–1640px',
  )
} finally {
  await browser.close()
  await f.close()
}
