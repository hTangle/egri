// Local-only production bundle. No agent, platform or external content.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { appFor } from '../server/app.ts'
import { Hub } from '../server/hub.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { Store, secret } from '../server/store.ts'
import { fileHref } from '../src/project-links.ts'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'egri-prototype-')))
const token = secret()
const store = new Store(':memory:', token)
const path = 'Demo 原型.html'
const html = `<!doctype html><style>button{font-size:27px}</style><button onclick="this.textContent='已选'">选择</button><script>
try { parent.document.title='changed' } catch { document.body.dataset.isolated='yes' }
fetch('/api/runtime').catch(()=>document.body.dataset.blocked='yes')
</script>`
const runtime = new Runtime(store, {
  roots: [root],
  files: { claude: 'offline' },
  run: async (_a, _p, out) => {
    out.finish('message', '![工作台](工作台.png)\n\n[打开可交互原型](Demo%20原型.html)')
  },
})
const app = appFor(new Hub(store), { runtime })
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
try {
  writeFileSync(join(root, path), html)
  writeFileSync(
    join(root, '工作台.png'),
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    ),
  )
  const { id } = runtime.request({ op: 'spawn', id: 'local', agent: 'claude', directory: root }) as {
    id: string
  }
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1500, height: 900 } })
  page.setDefaultTimeout(6000)
  let imageReads = 0
  page.on('request', (req) => {
    if (
      req.url() === url + '/api/runtime' &&
      req.postDataJSON()?.path === '工作台.png' &&
      req.postDataJSON()?.kind === 'file'
    )
      imageReads++
  })
  const btn = (name: string) => page.getByRole('button', { name, exact: true })
  await page.goto(url + '/#remote/' + id)
  await page.getByLabel('个人访问密钥').fill(token)
  await btn('登录').click()
  const composer = page.locator('.composer textarea')
  await composer.fill('查看原型')
  await composer.press('Enter')
  const thumb = page.locator('.project-image img')
  await thumb.waitFor()
  assert.equal(await thumb.evaluate((el) => (el as HTMLImageElement).naturalWidth), 1)
  const initial = await thumb.elementHandle()
  await composer.pressSequentially('保留草稿', { delay: 55 })
  await thumb.waitFor()
  console.log(
    '图片读取次数',
    imageReads,
    '原图片节点仍在',
    await initial!.evaluate((img) => img.isConnected),
  )
  assert.ok(await initial!.evaluate((img) => img.isConnected))
  assert.equal(imageReads, 1)
  await page.getByRole('link', { name: '打开可交互原型' }).click()
  const iframe = page.frameLocator('iframe[title=交互原型]')
  const select = iframe.getByText('选择', { exact: true })
  await select.waitFor()
  await iframe.locator('body[data-isolated=yes][data-blocked=yes]').waitFor()
  assert.equal(await select.evaluate((e) => getComputedStyle(e).fontSize), '27px')
  await select.click()
  await btn('手机').click()
  await iframe.getByText('已选').waitFor()
  assert.equal(await iframe.locator('html').evaluate((e) => e.clientWidth), 390)
  await page.getByTitle('全屏预览', { exact: true }).click()
  assert.equal((await page.locator('.prototype.expanded').boundingBox())!.width, 1500)
  await btn('桌面').click()
  assert.equal(await iframe.locator('html').evaluate((e) => e.clientWidth), 1440)
  await page.getByTitle('退出全屏预览').click()
  await btn('源码').click()
  assert.equal(await page.locator('.document-source').textContent(), html)
  await btn('预览').click()
  await select.waitFor()
  const openTab = page.waitForEvent('popup')
  await page.getByRole('link', { name: '在浏览器打开' }).click()
  const tab = await openTab
  tab.setDefaultTimeout(6000)
  await tab.frameLocator('iframe').getByText('选择').waitFor()
  assert.equal(tab.url(), url + fileHref(id, path))
  assert.equal(await tab.title(), path + ' · Egri')
  assert.ok(await tab.evaluate(() => window.opener === null))
  const guest = await browser.newPage({ locale: 'zh-CN', viewport: { width: 390, height: 800 } })
  guest.setDefaultTimeout(6000)
  await guest.goto(tab.url())
  await guest.getByLabel('个人访问密钥').waitFor()
  assert.equal(await guest.locator('iframe').count(), 0)
  await tab.close()
  const requests: string[] = []
  guest.on('request', (req) => {
    if (req.url().includes('/api/')) requests.push(new URL(req.url()).pathname)
  })
  const dialog = page.getByRole('dialog', { name: '限时分享' })
  const createLink = async () => {
    await btn('限时分享').click()
    await dialog.getByLabel('分享有效期').selectOption('86400')
    await btn('生成链接').click()
    const link = await dialog.getByLabel('限时分享链接').inputValue()
    // Exercise the intranet fallback without touching the user's clipboard.
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })
      document.execCommand = (cmd) =>
        cmd === 'copy' &&
        (document.activeElement as HTMLTextAreaElement)?.value ===
          (document.querySelector('input[aria-label="限时分享链接"]') as HTMLInputElement)?.value
    })
    await btn('复制链接').click()
    await dialog.getByText('已复制链接').waitFor()
    assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth))
    assert.ok(await dialog.locator('.body').evaluate((el) => el.scrollWidth <= el.clientWidth))
    assert.ok(link.startsWith(url + '/?preview=shared#') && !link.includes(id) && !link.includes(token))
    await dialog.getByTitle('关闭', { exact: true }).click()
    return link
  }
  const shared = await createLink()
  await guest.goto(shared)
  const sandbox = guest.frameLocator('iframe')
  await sandbox.locator('body[data-isolated=yes][data-blocked=yes]').waitFor()
  await guest.getByAltText('Egri').waitFor()
  await sandbox.getByText('选择').click()
  await sandbox.getByText('已选').waitFor()
  assert.equal(await guest.getByText('返回会话').count(), 0)
  assert.ok(await guest.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert.deepEqual(requests, ['/api/preview-share', '/api/runtime/prototype-frame'])
  writeFileSync(join(root, path), html.replace('选择', '更新'))
  await iframe.getByText('更新').waitFor()
  assert.equal(await composer.inputValue(), '保留草稿')
  assert.equal(imageReads, 1)
  assert.ok(await initial!.evaluate((img) => img.isConnected))
  await guest.reload()
  await sandbox.getByText('选择').waitFor()
  await btn('限时分享').click()
  await btn('撤销').click()
  await btn('撤销').waitFor({ state: 'detached' })
  await dialog.getByTitle('关闭', { exact: true }).click()
  await guest.reload()
  await guest.getByText('无法打开分享').waitFor()
  assert.equal(await guest.locator('iframe').count(), 0)
  await thumb.click()
  await page.getByTitle('放大查看').click()
  await page.locator('.yarl__root').waitFor()
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 390, height: 800 })
  const imageLink = await createLink()
  await guest.goto(imageLink)
  const sharedImage = guest.locator('.document-image img')
  await sharedImage.waitFor()
  assert.equal(await sharedImage.evaluate((e) => (e as HTMLImageElement).naturalWidth), 1)
  await sharedImage.click()
  await guest.locator('.yarl__root').waitFor()
  await guest.keyboard.press('Escape')
  // Shorten a real grant in this disposable database. An already open tab must expire too.
  store.db.prepare('UPDATE preview_shares SET expires=?').run(Date.now() + 1200)
  await guest.reload()
  await sharedImage.waitFor()
  await guest.getByText('无法打开分享').waitFor()
  assert.equal(await sharedImage.count(), 0)
  await guest.close()
  console.log(
    'verified authenticated new tab, isolated guest, frozen HTML, revocation, image sharing and expiry',
  )
  await page.goto(url + fileHref(id, path))
  await iframe.getByText('更新').waitFor()
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  console.log(
    'verified HTML interaction, sandbox, responsive sizing, source, hot reload, draft, inline images, zoom and mobile direct link',
  )
} finally {
  await browser.close()
  app.server.closeAllConnections()
  await app.close()
  store.db.close()
  rmSync(root, { recursive: true, force: true })
}
