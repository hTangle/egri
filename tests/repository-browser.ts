// Only temporary Git data and the local Egri web UI. Never connect to an office app.
import { randomBytes } from 'node:crypto'
import assert from 'node:assert/strict'
import { dirname, basename } from 'node:path'
import { existsSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { Store, secret, profile, key } from '../server/store.ts'
import { Hub } from '../server/hub.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { appFor } from '../server/app.ts'
import { personalAssistant } from '../server/assistant.ts'
import { remoteProject } from './repository-remote.ts'
import { codeProject } from './code-project.ts'

const p = codeProject()
// A workspace may have its own commit as well as independent child repositories.
p.git('init', '-q', dirname(p.directory))
p.git('-C', dirname(p.directory), 'commit', '--allow-empty', '-qm', 'parent')
const remote = await remoteProject(p)
p.git('update-ref', 'refs/remotes/origin/v1.2.3', p.sha)
const token = secret()
const store = new Store(':memory:', token)
const hub = new Hub(store)
const runtime = new Runtime(store, { roots: [dirname(p.directory)], files: { claude: 'test' } })
const app = appFor(hub, { runtime })
const model = process.env.EGRI_TEST_MODEL
const live = process.argv.includes('--live')
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
try {
  if (live) assert.ok(model)
  const marker = 'TIP-' + randomBytes(6).toString('hex')
  let calls = 0
  hub.personal = async (job, signal) => {
    calls++
    assert.ok(job.prompt.includes(marker))
    assert.ok(!job.prompt.includes(p.marker))
    assert.ok(!job.prompt.includes(remote.remote.marker))
    assert.doesNotMatch(job.prompt, /WORKTREE|STAGED/)
    if (live) return personalAssistant(job, signal)
    const { passages } = JSON.parse(job.prompt)
    return {
      answer: JSON.stringify({ action: 'code', answer: '查到 ' + marker, references: [passages[0].id] }),
    }
  }
  const owner = profile(store.accounts.get('admin')!)
  const member = (name: string) =>
    hub.saveMember(owner, { id: '', name, ids: { feishu: name }, enabled: true, role: 'member' })
  member('小南')
  member('小北')
  const bot = hub.saveBot(owner, {
    id: '',
    enabled: true,
    name: '代码问答助手',
    backend: 'personal',
    prompt: '',
    model,
    users: [],
    skills: [],
    rules: [],
    defaultGroupRule: { activity: 'mention', reply: 'thread' },
  })
  hub.platformBots.feishu = bot.id
  const address = await app.listen({ host: '127.0.0.1', port: 0 })
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1380, height: 900 } })
  page.setDefaultTimeout(6500)
  const errors: string[] = []
  page.on('pageerror', (err) => errors.push(err.name))
  page.on('dialog', (d) => d.accept())
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await page.goto(address)
  await page.getByLabel('个人访问密钥').fill(token)
  await button('登录').click()
  async function open() {
    if (page.viewportSize()!.width < 800) await button('导航').click()
    await button('智能体').click()
    await button('配置').click()
    await page.getByRole('dialog').getByRole('button', { name: '能力与权限', exact: true }).click()
    await page.getByText('仓库可见性').waitFor()
  }
  await open()
  const parent = page.locator('.repo-row').filter({ hasText: basename(dirname(p.directory)) })
  const row = page.locator('.repo-row').filter({ hasText: '账单项目' })
  await parent.click()
  await page.getByLabel('只读版本').waitFor()
  await page.locator('.repo-editor .subproject').click()
  assert.match(await row.innerText(), /默认不可见/)
  const toggle = page.getByRole('switch', { name: '账单项目 默认可见' })
  await toggle.click()
  const version = page.getByLabel('只读版本')
  assert.match(await version.locator('option:checked').innerText(), /本地/)
  await version.selectOption({ label: '固定 · origin/v1.2.3 · ' + p.sha.slice(0, 8) })
  assert.match(await version.locator('option:checked').innerText(), /固定 · origin/)
  await button('载入 origin 远端分支').click()
  await version.selectOption({ label: '远端 · origin/release/stable' })
  await page.getByLabel('业务关键词（可选）').fill('发票 invoice')
  await page.getByLabel('问答名称').fill('billing')
  await page.getByLabel('小北').check()
  await page.getByLabel('排除群聊').fill('excluded')
  assert.equal(store.repositoryAccess.all().length, 0)
  await button('保存智能体').click()
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  remote.remote.put(p.path, p.source(marker))
  remote.remote.put('release.md', 'v2')
  const latest = remote.remote.commit()
  assert.notEqual(latest, p.sha)
  remote.publish(latest)
  const ask = (
    sender: string,
    chat?: string,
    text = '请只返回 src/invoice.ts 中 lookupInvoice 的返回值。',
  ) =>
    hub.dispatch({
      platform: 'feishu',
      sender,
      group: !!chat,
      mention: !!chat,
      id: key(),
      chat: chat ?? 'dm',
      text,
    })
  assert.doesNotMatch((await ask('小北'))!, /billing|CLOUD/)
  assert.doesNotMatch((await ask('guest', 'excluded'))!, /billing|CLOUD/)
  assert.equal(calls, 0)
  const reply = await ask('小南')
  assert.ok(reply?.includes(marker), '缺少临时仓库标记')
  assert.ok(reply?.includes(latest.slice(0, 8)))
  assert.equal(calls, 1)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.reload()
  await open()
  assert.match(await row.innerText(), /默认可见.*2 个例外/)
  await row.click()
  assert.match(await version.locator('option:checked').innerText(), /origin\/release\/stable/)
  assert.equal(await page.getByLabel('排除群聊').inputValue(), 'excluded')
  assert.ok(await page.getByLabel('小北').isChecked())
  assert.equal(await page.locator('.repo-access').evaluate((n) => n.scrollWidth <= n.clientWidth + 1), true)
  await button('恢复为全部不可见').click()
  await button('保存智能体').click()
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  assert.doesNotMatch((await ask('小南', undefined, '我能查哪些仓库？'))!, /billing|CLOUD/)
  assert.equal(calls, 1)
  await open()
  const defaults = page.getByRole('switch', { name: '默认开放代码仓库' })
  assert.equal(await defaults.getAttribute('aria-checked'), 'false')
  await defaults.click()
  await parent.click()
  await page.locator('.repo-editor .subproject').click()
  assert.match(await row.innerText(), /跟随默认开放/)
  await toggle.click()
  await button('保存智能体').click()
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  assert.equal(store.repositoryAccess.all()[0].defaultVisible, true)
  assert.doesNotMatch((await ask('guest', 'team', '!代码'))!, /账单项目/)
  await page.reload()
  await open()
  assert.equal(await defaults.getAttribute('aria-checked'), 'true')
  assert.match(await row.innerText(), /默认不可见/)
  await row.click()
  await button('恢复为跟随默认开放').click()
  await button('保存智能体').click()
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  assert.match((await ask('guest', 'team', '!代码'))!, /账单项目/)
  assert.equal(calls, 1)
  assert.deepEqual(errors, [])
  console.log(
    '仓库权限桌面配置、成员和群排除、自然语言问答与远端提交更新、390px 刷新、默认开放与单仓例外均通过。模型调用为' +
      (live ? '真实 Claude Code 一次' : '本地替身') +
      '。未连接飞书。',
  )
} finally {
  await browser.close()
  await app.close()
  store.db.close()
  await remote.dispose()
  p.dispose()
}
