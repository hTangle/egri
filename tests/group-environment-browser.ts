import { environmentFixture, envName } from './group-environment-fixture.ts'
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { saveGrant } from '../server/group-skill-grants.ts'

const f = environmentFixture()
const browser = await chromium.launch({ channel: 'chrome' })
try {
  await f.defaults('skill', ['oc_red'])
  f.create('guide', 'Shared notes')
  saveGrant(f.store, f.bot, envName, 'a'.repeat(64), [])
  const url = await f.app.listen({ host: '127.0.0.1', port: 0 })
  const ctx = await browser.newContext({
    locale: 'zh-CN',
    serviceWorkers: 'block',
    viewport: { width: 1450, height: 900 },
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
  p.setDefaultTimeout(5000)
  const button = (name: string) => p.getByRole('button', { name, exact: true })
  const card = p.locator('.environment-card')
  const fits = async () =>
    assert.deepEqual(
      await p
        .locator('dialog[open],.skill-library,.skill-scroll,.environment-card,.skill-actions')
        .evaluateAll((a) =>
          a.filter((el) => el.scrollWidth > el.clientWidth + 2).map((el) => el.className),
        ),
      [],
    )
  await p.goto(url)
  for (const name of ['智能体', '知识库与技能', '本机 Skills']) await button(name).click()
  await card.getByText('待确认只读授权').waitFor()
  await fits()
  await p.getByLabel('全选当前结果').check()
  await button('批量授权（1）').waitFor()
  await p.getByLabel('搜索本机技能').fill('sample-site')
  await button('需处理 1').click()
  assert.ok(await p.getByLabel('全选当前结果').isDisabled())
  await button('设置群聊查询').click()
  const toggle = p.getByLabel('允许群聊只读查询环境')
  await toggle.check()
  assert.ok(await p.getByLabel('排除群 · oc_red').isDisabled())
  await p.getByLabel('排除群 · oc_blue').check()
  await button('保存设置').click()
  await button('已授权 1').click()
  await card.getByText('群聊只读').waitFor()
  assert.equal(await f.turn(), undefined)
  assert.ok((await f.turn('oc_future'))?.environment)
  await p.setViewportSize({ width: 360, height: 760 })
  await fits()
  await button('设置群聊查询').click()
  await fits()
  assert.ok(await toggle.isChecked())
  await toggle.uncheck()
  await button('撤销授权').click()
  await button('未授权 1').click()
  await card.getByText('群聊未授权').waitFor()
  await fits()
  await button('设置群聊查询').click()
  await toggle.check()
  assert.ok(await p.getByLabel('排除群 · oc_blue').isChecked())
  await p.getByLabel('排除群 · oc_blue').uncheck()
  await button('保存设置').click()
  await button('已授权 1').click()
  assert.ok((await f.turn())?.environment)
  f.install('exit 92', false)
  await button('重新扫描').click()
  await button('需处理 1').click()
  await card.getByText('需核验安装').waitFor()
  await fits()
  await button('设置群聊查询').click()
  assert.ok(await toggle.isDisabled())
  assert.deepEqual(errors, [])
  console.log(
    'PASS Chrome desktop and mobile layouts, dedicated grant, exclusions, disable, verification failure',
  )
} finally {
  await browser.close()
  await f.close()
}
