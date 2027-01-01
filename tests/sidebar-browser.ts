import './fixtures/test-plugins.ts'
// Exercise the production workbench against a temporary, offline Runtime.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { Hub } from '../server/hub.ts'
import { secret, Store } from '../server/store.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { localProjects } from '../server/runtime/projects.ts'
import { appFor } from '../server/app.ts'

const base = realpathSync(mkdtempSync(join(tmpdir(), 'egri-sidebar-')))
const [state, one, two, empty, extra] = ['state', 'company/portal', 'mobile/portal', 'docs', 'notes'].map(
  (p) => join(base, p),
)
for (const dir of [state, one, two, empty, extra]) mkdirSync(dir, { recursive: true })
const token = secret()
const store = new Store(':memory:', token)
const hub = new Hub(store)
const owner = store.accounts.get('admin')!
const bot = hub.saveBot(owner, {
  id: '',
  name: '研发助手',
  enabled: true,
  backend: 'faq',
  users: [],
  prompt: '',
  rules: [],
  skills: [{ name: '发布', content: '核对变更' }],
})
hub.create(owner, { bot: bot.id, title: '整理版本发布清单' })
const office = hub.create(owner, { bot: bot.id, title: '不展示的群消息' })
store.sessions.put({ ...office, inbox: 'feishu' })
const historyDirs: string[] = []
const finishJobs: (() => void)[] = []
const runtime = new Runtime(store, {
  ...localProjects(store, realpathSync('.'), state, [one, two, empty], true, async () => extra),
  files: { claude: 'fake', codex: 'fake' },
  readers: {
    codex: {
      async list(t) {
        historyDirs.push(t.directory)
        return []
      },
      async read() {
        throw Error('unexpected import')
      },
    },
  },
  run: async (_, prompt, out, signal) => {
    if (prompt.text === '清单示例') {
      out.finish('list', '- [x] 整理需求\n- [ ] 运行测试')
      return
    }
    if (prompt.text === '无清单') {
      out.finish('plain', '普通答复')
      return
    }
    assert.equal(prompt.text, '后台任务布局检查')
    out.native(crypto.randomUUID())
    const tasks = [
      { content: '读取需求', status: 'completed' },
      { content: prompt.directory === two ? '核对文档' : '核对布局', status: 'in_progress' },
      { content: '运行回归测试', status: 'pending' },
    ] as const
    out.todos!([...tasks])
    const titles = prompt.directory === two ? ['校验文档引用', '生成配置说明'] : ['检查组件布局']
    const jobs = titles.map((title, i) => ({
      id: crypto.randomUUID(),
      title,
      background: true,
      kind: '子任务' as const,
      since: Date.now(),
      state: i ? ('pending' as const) : ('running' as const),
      read: async () => ({
        output: title + '的输出',
        bytes: Buffer.byteLength(title + '的输出'),
        truncated: false,
      }),
    }))
    out.background!(jobs.length, jobs)
    out.phase!('background')
    return new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve('cancelled'), { once: true })
      finishJobs.push(() => {
        out.todos!(tasks.map(({ content }) => ({ content, status: 'completed' })))
        out.background!(0)
        out.finish('reply', '检查完成')
        resolve(undefined)
      })
    })
  },
})
const titles = [
  '移动端手势和状态栏',
  '整理本周更新记录',
  '排查登录回调在多环境下偶发超时的问题',
  '连接状态处理',
  '优化表单校验',
  '完善项目权限',
  '同步消息记录',
  '搜索交互优化',
  '搜索结果排序',
]
const ids: string[] = []
for (const [i, title] of titles.entries()) {
  await wait(3)
  const { id } = runtime.request({
    op: 'spawn',
    id: 'local',
    agent: 'codex',
    directory: i ? one : two,
  }) as { id: string }
  runtime.request({ op: 'rename', id, title })
  ids.push(id)
}
const addMessage = store.db.prepare('INSERT INTO runtime_messages(session,json) VALUES(?,?)')
for (const n of [4, 2, 3, 7, 6, 5, 1]) {
  addMessage.run(
    ids.at(-1)!,
    JSON.stringify({
      id: 'msg' + n,
      time: n,
      role: 'agent',
      text: 'https://git.example.invalid/team/demo/merge_requests/' + n,
    }),
  )
}
const app = appFor(hub, { secure: false, runtime })
const url = await app.listen({ host: '127.0.0.1', port: 0 })
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
try {
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1360, height: 850 } })
  page.setDefaultTimeout(5500)
  const errors: string[] = []
  page.on('pageerror', (err) => errors.push(err.name))
  const btn = (name: string) => page.getByRole('button', { name, exact: true })
  const list = page.locator('.inbox')
  const dialog = page.getByRole('dialog')
  const row = (text: string) => page.locator('.inbox-row').filter({ hasText: text })
  async function shot(name: string) {
    if (process.env.EGRI_SIDEBAR_SHOTS)
      await page.screenshot({ path: join(process.env.EGRI_SIDEBAR_SHOTS, name + '.png') })
  }
  const menu = async (title: string) => {
    await row(title).hover()
    await btn('会话操作 · ' + title).click()
  }
  await page.goto(url + '/#remote/' + ids.at(-1))
  await page.getByLabel('个人访问密钥').fill(token)
  await btn('登录').click()
  await row(titles[8]).waitFor()
  await page.locator('.composer textarea').fill('草稿仍然在这里')
  await list.locator('.recent .inbox-row').filter({ hasText: '研发助手' }).waitFor()
  assert.equal(await row('不展示的群消息').count(), 0)
  await shot('grouped')
  if (!(await page.getByTitle('关闭详情').isVisible())) await page.getByTitle('会话详情').click()
  const links = page.locator('.session-mrs a')
  const toggle = btn('展开其余 2 个 MR')
  await toggle.waitFor()
  assert.deepEqual(await links.locator('b').allTextContents(), ['!7', '!6', '!5', '!4', '!3'])
  assert.equal(await links.first().getAttribute('target'), '_blank')
  await toggle.click()
  assert.equal(await links.count(), 7)
  await page.locator('.session-mrs button').click()
  await toggle.waitFor()
  assert.equal(await links.count(), 5)
  await page.getByTitle('关闭详情').click()
  const rail = page.locator('.mast')
  const sidebarBounds = await list.boundingBox()
  assert.equal(sidebarBounds?.y, 0)
  assert.equal(sidebarBounds?.height, 850)
  assert.equal(sidebarBounds?.x, (await rail.boundingBox())?.width)
  await page.getByTitle('收起会话列表').click()
  await list.waitFor({ state: 'hidden' })
  await btn('会话').click()
  await list.waitFor()
  await btn('搜索').click()
  await page.getByLabel('搜索会话', { exact: true }).press('Escape')
  await page.getByLabel('搜索会话', { exact: true }).waitFor({ state: 'hidden' })
  const folders = list.locator('.project-head')
  const docs = folders.filter({ hasText: 'docs' })
  await btn('筛选与排序').click()
  await btn('折叠所有项目').click()
  assert.equal(await list.locator('.project .inbox-row').count(), 0)
  assert.equal(await folders.count(), 3)
  await docs.dragTo(folders.first(), { targetPosition: { x: 28, y: 4 } })
  assert.equal(await folders.first().textContent(), 'docs')
  await docs.press('Alt+ArrowDown')
  assert.equal(await folders.nth(1).textContent(), 'docs')
  await btn('筛选与排序').click()
  await btn('展开所有项目').click()
  const project = page.locator('.project').filter({ hasText: 'company' })
  assert.equal(await project.locator('.inbox-row').count(), 5)
  assert.equal(await list.locator('.project').count(), 3)
  assert.equal(historyDirs.length, 0)
  await project.getByText('显示更多', { exact: false }).click()
  assert.equal(await project.locator('.inbox-row').count(), 8)
  await menu(titles[3])
  await btn('置顶会话').click()
  await page.locator('.pinned').getByText(titles[3]).waitFor()
  assert.equal(await row(titles[3]).count(), 1)
  await menu(titles[6])
  await btn('置顶会话').click()
  const pinned = list.locator('.pinned .session-caption span')
  assert.deepEqual(await pinned.allTextContents(), [titles[6], titles[3]])
  await row(titles[3]).dragTo(row(titles[6]), { targetPosition: { x: 35, y: 4 } })
  assert.deepEqual(await pinned.allTextContents(), [titles[3], titles[6]])
  assert.deepEqual(await list.locator('.side-scope').allTextContents(), ['置顶', '项目', '最近'])
  await project.locator('.project-head').click()
  await page.keyboard.press('Control+k')
  await page.keyboard.type('search')
  const search = page.getByLabel('搜索会话', { exact: true })
  assert.equal(await search.inputValue(), 'search')
  await search.fill('不展示的群消息')
  await list.getByText('没有匹配的会话').waitFor()
  await search.fill('搜索')
  await search.press('ArrowDown')
  const chosen = await list.locator('[data-cursor] .session-caption span').textContent()
  await search.press('Enter')
  await page.locator('.inbox-row[aria-current]').filter({ hasText: chosen! }).waitFor()
  await row(titles[8]).click()
  await page.waitForFunction(
    () => document.querySelector<HTMLTextAreaElement>('.composer textarea')?.value === '草稿仍然在这里',
  )
  await row(titles[4]).click({ button: 'right' })
  await btn('重命名').click()
  await page.getByLabel('会话名称').fill('新的界面测试')
  await btn('保存').click()
  await row('新的界面测试').waitFor()
  assert.equal(runtime.detail(ids[4]).session.title, '新的界面测试')
  await menu('新的界面测试')
  await btn('归档会话').click()
  await row('新的界面测试').waitFor({ state: 'detached' })
  await btn('筛选与排序').click()
  await btn('归档').click()
  await row('新的界面测试').waitFor()
  await menu('新的界面测试')
  await btn('恢复会话').click()
  await row('新的界面测试').waitFor({ state: 'detached' })
  await page.getByTitle('清除筛选').click()
  await project.locator('.project-head').hover()
  await project.getByRole('button', { name: '项目操作 · portal' }).click()
  await project.getByRole('button', { name: '查看原生历史 · portal' }).click()
  await dialog.getByText(/未找到该项目的原生会话/).waitFor()
  assert.deepEqual(historyDirs, [one])
  await btn('关闭').click()
  const mobileProject = page.locator('.project').filter({ hasText: 'mobile' })
  await mobileProject.locator('.project-head').hover()
  await mobileProject.getByRole('button', { name: '新建会话 · portal' }).click()
  assert.equal(await page.getByLabel('工作目录').inputValue(), two)
  await btn('启动会话').click()
  await dialog.waitFor({ state: 'detached' })
  const created = runtime.detail(page.url().split('#remote/')[1]).session
  assert.equal(created.agent, 'codex')
  assert.equal(created.directory, two)
  await btn('添加项目').click()
  await page.waitForFunction(
    (p) => document.querySelector<HTMLSelectElement>('#work-directory')?.value === p,
    extra,
  )
  await btn('关闭').click()
  await page.locator('.project-head').filter({ hasText: 'notes' }).click()
  assert.equal(await page.getByLabel('工作目录').inputValue(), extra)
  await btn('关闭').click()
  await project.locator('.project-head').click()
  await page.reload()
  await page.locator('.pinned').getByText(titles[3]).waitFor()
  assert.equal(await project.locator('.project-head').getAttribute('aria-expanded'), 'false')
  await page.locator('.composer textarea').waitFor()
  assert.deepEqual(await pinned.allTextContents(), [titles[3], titles[6]])
  assert.equal(await folders.nth(1).textContent(), 'docs')
  await project.locator('.project-head').click()
  await page.mouse.move(540, 240)
  await shot('pinned')
  await btn('筛选与排序').click()
  await btn('按最近更新').click()
  await page.reload()
  await row('新的界面测试').waitFor()
  assert.equal(await folders.count(), 4)
  assert.equal(await list.locator('.project .inbox-row').count(), 0)
  assert.equal(await list.locator('.recent .inbox-row').count(), 9)
  assert.equal(await row(titles[3]).count(), 1)
  await page.locator('.composer textarea').waitFor()
  assert.equal(await row('不展示的群消息').count(), 0)
  await shot('recent')
  await folders.filter({ hasText: 'mobile' }).click()
  assert.equal(await list.locator('.recent .inbox-row').count(), 2)
  await page.getByTitle('查看所有项目的最近会话').click()
  assert.equal(await list.locator('.recent .inbox-row').count(), 9)
  await btn('筛选与排序').click()
  await btn('按项目分组').click()
  await page.setViewportSize({ width: 390, height: 820 })
  await btn('切换会话').click()
  await list.waitFor()
  await btn('筛选与排序').click()
  await btn('全部会话').click()
  await shot('mobile')
  assert.ok(await list.evaluate((e) => e.scrollWidth <= e.clientWidth))
  await btn('会话操作 · ' + titles[3]).click()
  await btn('下移').click()
  assert.deepEqual(await pinned.allTextContents(), [titles[6], titles[3]])
  await btn('会话操作 · ' + titles[3]).click()
  await btn('取消置顶').click()
  await row(titles[0]).click()
  await list.waitFor({ state: 'hidden' })
  assert.equal(page.url().split('#remote/')[1], ids[0])
  await btn('切换会话').click()
  await list.waitFor()
  await btn('项目操作 · notes').click()
  page.once('dialog', async (dialog) => {
    await dialog.dismiss()
  })
  await btn('删除项目').click()
  assert.ok(runtime.index().machines[0].roots.includes(extra))
  await btn('项目操作 · notes').click()
  page.once('dialog', async (dialog) => {
    assert.ok(dialog.message().includes(extra))
    await dialog.accept()
  })
  await btn('删除项目').click()
  await btn('项目操作 · notes').waitFor({ state: 'detached' })
  assert.ok(!runtime.index().machines[0].roots.includes(extra))
  assert.ok(existsSync(extra))
  assert.equal(page.url().split('#remote/')[1], ids[0])
  await page.setViewportSize({ width: 1360, height: 860 })
  const pickNotes = async () => {
    await btn('添加项目').click()
    await page.waitForFunction(
      (p) => document.querySelector<HTMLSelectElement>('#work-directory')?.value === p,
      extra,
    )
  }
  await pickNotes()
  await btn('启动会话').click()
  await dialog.waitFor({ state: 'detached' })
  const noteId = page.url().split('#remote/')[1]
  assert.equal(runtime.detail(noteId).session.directory, extra)
  const notes = page.locator('.project-head').filter({ hasText: 'notes' })
  await notes.hover()
  await btn('项目操作 · notes').click()
  page.once('dialog', async (d) => {
    await d.accept()
  })
  await btn('删除项目').click()
  await btn('项目操作 · notes').waitFor({ state: 'detached' })
  assert.ok(!page.url().includes(noteId))
  await pickNotes()
  await btn('关闭').click()
  assert.equal(runtime.detail(noteId).session.directory, extra)
  await page.reload()
  await notes.hover()
  await btn('项目操作 · notes').waitFor()
  for (const id of [ids[0], ids[8]]) {
    await runtime.request({ op: 'send', id, text: '后台任务布局检查' })
  }
  await page.goto(url + '/#remote/' + ids[0])
  await page.reload()
  const jobs = page.locator('.overview [aria-label="后台任务"]')
  const items = jobs.locator('button.running-item')
  await items.nth(1).waitFor()
  assert.equal(await items.count(), 2)
  assert.match(await items.first().innerText(), /运行中/)
  assert.match(await items.nth(1).innerText(), /等待中/)
  assert.doesNotMatch(await list.innerText(), /后台任务|校验文档引用|检查组件布局/)
  const plan = page.locator('.overview .checklist')
  const progress = page.getByTitle('会话详情', { exact: true })
  await plan.getByText('核对文档').waitFor()
  assert.equal(await progress.innerText(), '1/3')
  assert.deepEqual(await plan.locator('small').allTextContents(), ['已完成', '进行中', '待处理'])
  const planToggle = page.locator('.overview .session-plan button')
  await planToggle.click()
  await plan.waitFor({ state: 'detached' })
  assert.match(await planToggle.innerText(), /1\/3/)
  await planToggle.click()
  await plan.getByText('核对文档').waitFor()
  await shot('session-jobs')
  await items.first().click()
  await btn('查看最新输出').click()
  await dialog.getByText('校验文档引用的输出', { exact: true }).waitFor()
  await btn('关闭').click()
  await row(titles[8]).click()
  await jobs.getByText('检查组件布局').waitFor()
  await plan.getByText('核对布局').waitFor()
  assert.doesNotMatch(await plan.innerText(), /核对文档/)
  assert.equal(await items.count(), 1)
  await page.setViewportSize({ width: 390, height: 844 })
  await jobs.waitFor({ state: 'hidden' })
  assert.equal(await progress.innerText(), '1/3')
  await page.getByTitle('会话详情').click()
  await items.first().waitFor()
  await plan.getByText('核对布局').waitFor()
  assert.ok(await plan.evaluate((n) => n.scrollWidth <= n.clientWidth + 1))
  assert.ok(await items.first().evaluate((n) => n.scrollWidth <= n.clientWidth + 1))
  await shot('session-jobs-mobile')
  await items.first().click()
  await btn('查看最新输出').click()
  await dialog.getByText('检查组件布局的输出', { exact: true }).waitFor()
  await btn('关闭').click()
  for (const finish of finishJobs) finish()
  await jobs.waitFor({ state: 'detached' })
  await progress.getByText('3/3').waitFor()
  assert.equal(await plan.locator('[data-step="completed"]').count(), 3)
  assert.equal(await links.count(), 5)
  await page.reload()
  await progress.getByText('3/3').waitFor()
  await progress.click()
  await plan.getByText('核对布局').waitFor()
  assert.equal(await plan.locator('[data-step="completed"]').count(), 3)
  await runtime.request({ op: 'send', id: ids[8], text: '清单示例' })
  await planToggle.getByText('回复清单').waitFor()
  await plan.getByText('整理需求').waitFor()
  assert.deepEqual(await plan.locator('small').allTextContents(), ['已完成', '待处理'])
  assert.equal(runtime.detail(ids[8]).todos.length, 0)
  await runtime.request({ op: 'send', id: ids[8], text: '无清单' })
  await plan.waitFor({ state: 'detached' })
  assert.equal(await progress.innerText(), '')
  assert.equal(runtime.activeCounts().background, 0)
  console.log(
    'PASS background jobs only in selected session details, distinct outputs on desktop and mobile',
  )
  assert.deepEqual(errors, [])
  console.log(
    '侧栏通过双栏导航、项目删除与恢复、项目与置顶拖动、批量折叠、最近筛选、平台来信隔离、新建、原生历史、快捷搜索、草稿、重命名、归档恢复、刷新和窄屏检查。',
  )
} finally {
  await browser.close()
  await runtime.shutdown()
  app.server.closeAllConnections()
  await app.close()
  store.db.close()
  rmSync(base, { recursive: true, force: true })
}
