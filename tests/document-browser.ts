import './fixtures/test-plugins.ts'
// Exercise the production bundle with a temporary project. No CLI, model, or office connection.
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { appFor } from '../server/app.ts'
import { Hub } from '../server/hub.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { Store, secret } from '../server/store.ts'
import { fileHref } from '../src/project-links.ts'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'egri-reader-')))
const roots = ['one', 'two'].map((name) => join(root, name))
const path = 'docs/example-design.md'
const conclusion = '单元测试通过，完整闭环没通过。'
const paragraph = '应该说：**' + conclusion + '**不应该忽略失败。'
const body =
  '# 本地文档\n\n[下一页](./中文%20说明.md)\n\n' +
  paragraph +
  '\n\n![不自动加载](https://example.org/a.png)\n\n<script>window.alert("error")</script>\n' +
  '\n讨论内容。\n'.repeat(90)
const title = '整理项目文档'
function hold() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
const pause = hold()
const streaming = hold()
const edited = hold()
const token = secret()
const store = new Store(':memory:', token)
const runtime = new Runtime(store, {
  roots,
  files: { claude: 'offline' },
  run: async (_agent, prompt, out) => {
    if (prompt.text === '修改标题') {
      const file = join(roots[0], path)
      writeFileSync(file + '.new', body.replace('本地文档', '修订文档'))
      renameSync(file + '.new', file)
      await edited.promise
      out.finish('done', '修改完毕')
      return
    }
    out.delta('meta', '<!--egri-ti')
    out.delta('meta', 'tle:' + title + '-->')
    await pause.promise
    out.finish('meta')
    out.delta('summary', '应该说：**' + conclusion + '*')
    out.delta('summary', '*不应该忽略失败。')
    await streaming.promise
    out.finish('summary', paragraph)
    out.finish(
      'message',
      '[文档](' +
        path +
        ') [外链](https://example.org/docs/external.md) [本机](file://' +
        roots[0] +
        '/' +
        path +
        ')',
    )
  },
})
const app = appFor(new Hub(store), { runtime })
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
try {
  const spawn = (directory: string) =>
    (runtime.request({ op: 'spawn', id: 'local', agent: 'claude', directory }) as { id: string }).id
  for (const directory of roots) mkdirSync(join(directory, 'docs'), { recursive: true })
  writeFileSync(join(roots[0], path), body)
  writeFileSync(join(roots[0], 'docs/中文 说明.md'), '# 下一页')
  const id = spawn(roots[0])
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  const errors: string[] = []
  const page = await browser.newPage({ locale: 'zh-CN' })
  let reads = 0
  page.on('request', (req) => {
    if (req.url().endsWith('/api/runtime') && req.postDataJSON()?.kind === 'file') reads++
  })
  page.context().setDefaultTimeout(6000)
  page.on('pageerror', (err) => errors.push(err.name))
  page.on('dialog', async (dialog) => {
    if (/^(放弃未保存|将 test\.md )/.test(dialog.message())) return dialog.accept()
    errors.push('dialog')
    await dialog.dismiss()
  })
  page.on('request', (req) => {
    if (req.url().startsWith('https://example.org/')) errors.push('remote image')
  })
  const btn = (name: string) => page.getByRole('button', { name, exact: true })
  const link = (name: string) => page.getByRole('link', { name, exact: true })
  const original = url + '/' + path
  await page.goto(original)
  await page.getByLabel('个人访问密钥').fill(token)
  assert.equal(await page.locator('.document-body').count(), 0)
  await btn('登录').click()
  await page.locator('.document-body h1').waitFor()
  assert.equal(page.url(), url + fileHref(id, path))
  assert.equal(await page.locator('article strong').textContent(), conclusion)
  await btn('源码').click()
  assert.equal(await page.locator('.document-source').textContent(), body)
  await btn('预览').click()
  await btn('编辑').click()
  const field = page.getByLabel('编辑文件')
  await field.fill('# 编辑后的版本')
  await btn('保存').click()
  await page.getByRole('heading', { name: '编辑后的版本' }).waitFor()
  await btn('编辑').click()
  await field.fill('尚未保存')
  writeFileSync(join(roots[0], path) + '.swap', body)
  renameSync(join(roots[0], path) + '.swap', join(roots[0], path))
  await page.getByText(/已阻止覆盖/).waitFor()
  assert.ok(await btn('保存').isDisabled())
  assert.equal(await field.inputValue(), '尚未保存')
  await btn('取消').click()
  await page.getByRole('heading', { name: '本地文档' }).waitFor()
  await page.setViewportSize({ width: 390, height: 780 })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await link('下一页').click()
  await page.getByRole('heading', { name: '下一页' }).waitFor()
  assert.equal(page.url(), url + fileHref(id, 'docs/中文 说明.md'))
  await page.goBack()
  await page.getByRole('heading', { name: '本地文档' }).waitFor()
  await page.setViewportSize({ width: 1500, height: 900 })
  await link('返回会话').click()
  const composer = page.locator('.composer textarea')
  await page
    .getByLabel('选择文本附件')
    .setInputFiles({ name: 'test.md', mimeType: 'text/plain', buffer: Buffer.from('附加材料') })
  await page.waitForFunction(() =>
    document.querySelector<HTMLTextAreaElement>('.composer textarea')?.value.includes('附加材料'),
  )
  await page.getByLabel('选择文本附件').setInputFiles({
    name: '项目说明.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-1.5\ntest'),
  })
  await page.getByTitle('移除文件').click()
  await page.getByTitle('技能、MCP 与命令').click()
  await btn('读取本机扩展').waitFor()
  await page.keyboard.press('Escape')
  const mr = 'https://git.example.invalid/demo/project/merge_requests/123'
  await composer.fill('写文档 ' + mr + ' ' + mr + '/changes?test=1')
  await composer.press('Enter')
  await page.locator('.thread-name h3').filter({ hasText: title }).waitFor()
  await page.locator('.inbox-row').getByText(title, { exact: true }).waitFor({ timeout: 3200 })
  assert.ok(runtime.detail(id).session.thinking)
  assert.equal(await page.locator('.answer').count(), 0)
  pause.resolve()
  const strong = page.locator('.answer strong')
  await strong.waitFor()
  assert.equal(await strong.textContent(), conclusion)
  assert.equal(await strong.locator('..').textContent(), paragraph.replaceAll('**', ''))
  assert.ok(runtime.detail(id).session.thinking)
  streaming.resolve()
  await link('文档').waitFor()
  assert.equal(await strong.textContent(), conclusion)
  assert.ok(runtime.detail(id).messages.some((m) => m.text === paragraph))
  assert.equal(await link('外链').getAttribute('href'), 'https://example.org/docs/external.md')
  assert.equal(await page.locator('.answer a').last().getAttribute('href'), fileHref(id, path))
  if (!(await page.locator('.overview').isVisible())) await page.getByTitle('会话详情').click()
  const mrLink = page.locator('a[title="在新窗口打开 MR"]')
  await mrLink.waitFor()
  await page.locator('.overview').getByText('开发工具').click()
  await page.getByText(/第 1 轮 · 写文档/).waitFor()
  await btn('只读终端').click()
  await btn('授权本次只读终端').click()
  await page.getByLabel('只读命令').fill('pwd')
  await btn('执行').click()
  await page.locator('.ws-tools pre').filter({ hasText: roots[0] }).waitFor()
  if (process.platform === 'darwin' || existsSync('/usr/bin/bwrap')) {
    await btn('交互终端').click()
    await btn('授权并启动交互终端').click()
    const tty = page.locator('.term-host .xterm-helper-textarea')
    await tty.waitFor({ state: 'attached' })
    await page.waitForFunction(() => document.activeElement?.classList.contains('xterm-helper-textarea'))
    await page.keyboard.type('read -p "test>" reply && echo "$reply" > tty-result')
    await page.keyboard.press('Enter')
    await page.keyboard.type('pty-ok')
    await page.keyboard.press('Enter')
    const result = join(roots[0], 'tty-result')
    for (let i = 0; i < 60 && !existsSync(result); i++) await page.waitForTimeout(50)
    assert.equal(readFileSync(result, 'utf8').trim(), 'pty-ok')
    await page.keyboard.type('sleep 60')
    await page.keyboard.press('Enter')
    await page.waitForTimeout(200)
    await page.keyboard.press('Control+c')
    await page.keyboard.type('echo done > tty-interrupted')
    await page.keyboard.press('Enter')
    for (let i = 0; i < 60 && !existsSync(join(roots[0], 'tty-interrupted')); i++)
      await page.waitForTimeout(50)
    assert.ok(existsSync(join(roots[0], 'tty-interrupted')))
    await btn('关闭终端').click()
    await btn('授权并启动交互终端').waitFor()
  }
  await page.keyboard.press('Escape')
  await mrLink.waitFor()
  assert.equal(await mrLink.count(), 1)
  assert.equal(await mrLink.getAttribute('href'), mr)
  assert.equal(await mrLink.getAttribute('target'), '_blank')
  assert.match((await mrLink.getAttribute('rel')) ?? '', /noopener/)
  await composer.fill('保留这份草稿')
  await link('文档').click()
  const panel = page.locator('.document-panel')
  const area = panel.locator('.document-body')
  await panel.getByRole('heading', { name: '本地文档' }).waitFor()
  assert.equal(await area.locator('strong').textContent(), conclusion)
  assert.equal(page.context().pages().length, 1)
  assert.equal(page.url(), url + '/#remote/' + id)
  assert.equal(await composer.inputValue(), '保留这份草稿')
  const chatBox = (await composer.boundingBox())!
  assert.ok((await panel.boundingBox())!.x >= chatBox.x + chatBox.width)
  const divider = page.getByRole('separator', { name: '调整文档预览宽度' })
  const before = (await panel.boundingBox())!.width
  const grip = (await divider.boundingBox())!
  await page.mouse.move(grip.x + 5, grip.y + 200)
  await page.mouse.down()
  await page.mouse.move(grip.x - 95, grip.y + 200, { steps: 5 })
  await page.mouse.up()
  assert.ok((await panel.boundingBox())!.width > before + 96)
  await divider.press('ArrowRight')
  const resized = (await panel.boundingBox())!.width
  assert.ok(Math.abs(resized - before - 80) < 2)
  await page.getByTitle('关闭预览').click()
  await link('文档').click()
  await panel.getByRole('heading', { name: '本地文档' }).waitFor()
  assert.ok(Math.abs((await panel.boundingBox())!.width - resized) < 2)
  await divider.dblclick()
  assert.ok(Math.abs((await panel.boundingBox())!.width - before) < 2)
  const initialReads = reads
  writeFileSync(join(roots[0], 'docs/unrelated.md'), 'unrelated')
  await page.waitForTimeout(2400)
  assert.equal(reads, initialReads, '空闲和无关文件变化不得触发轮询')
  await link('下一页').click()
  await panel.getByRole('heading', { name: '下一页' }).waitFor()
  await page.getByTitle('返回上一篇').click()
  await panel.getByRole('heading', { name: '本地文档' }).waitFor()
  await area.evaluate((el) => (el.scrollTop = 260))
  await composer.fill('修改标题')
  await composer.press('Enter')
  await panel.getByRole('heading', { name: '修订文档' }).waitFor({ timeout: 1500 })
  assert.ok(runtime.detail(id).session.thinking)
  assert.ok(await area.evaluate((el) => el.scrollTop > 220))
  edited.resolve()
  await page.getByText('修改完毕', { exact: true }).waitFor()
  await btn('源码').click()
  const start = Date.now()
  writeFileSync(join(roots[0], path), body)
  await panel.locator('pre').filter({ hasText: '# 本地文档' }).waitFor({ timeout: 1500 })
  console.log('文件变更至预览更新', Date.now() - start, 'ms')
  renameSync(join(roots[0], 'docs'), join(roots[0], 'previous'))
  mkdirSync(join(roots[0], 'docs'))
  writeFileSync(join(roots[0], path), '# 新目录')
  await panel.locator('pre').filter({ hasText: '# 新目录' }).waitFor({ timeout: 2500 })
  const afterSwap = reads
  writeFileSync(join(roots[0], 'previous', path.split('/')[1]), '# 旧目录')
  await page.waitForTimeout(250)
  assert.equal(reads, afterSwap)
  writeFileSync(join(roots[0], path), body)
  await panel.locator('pre').filter({ hasText: '# 本地文档' }).waitFor({ timeout: 2500 })
  await btn('预览').click()
  await page.setViewportSize({ width: 390, height: 780 })
  const mobile = (await panel.boundingBox())!
  assert.ok((await composer.boundingBox())!.y >= mobile.y + mobile.height)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await composer.fill('草稿')
  await page.getByTitle('关闭预览').click()
  assert.equal(await panel.count(), 0)
  const closedReads = reads
  writeFileSync(join(roots[0], path), '# 关闭后')
  await page.waitForTimeout(300)
  assert.equal(reads, closedReads)
  assert.equal(await composer.inputValue(), '草稿')
  await page.context().setOffline(true)
  await page.getByText(/设备离线 · 保留草稿/).waitFor()
  assert.equal(await composer.inputValue(), '草稿')
  await page.context().setOffline(false)
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
  await page.locator('.remote-error').waitFor({ state: 'hidden' })
  assert.equal(await composer.inputValue(), '草稿')
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  writeFileSync(join(roots[1], path), '# 第二个项目')
  spawn(roots[1])
  await page.goto(original)
  await page.getByRole('heading', { name: '请选择项目' }).waitFor()
  await link(roots[1]).click()
  await page.getByRole('heading', { name: '第二个项目' }).waitFor()
  await page.goto(url + '/docs/missing.md')
  await page.getByText(/未找到文档/).waitFor()
  assert.deepEqual(errors, [])
  console.log(
    '浏览器验证通过，首轮中途标题、对话内预览、边写边看、源码更新、滚动和草稿保留、手机布局及旧地址',
  )
} finally {
  pause.resolve()
  streaming.resolve()
  edited.resolve()
  await browser.close()
  app.server.closeAllConnections()
  await app.close()
  store.db.close()
  rmSync(root, { recursive: true, force: true })
}
