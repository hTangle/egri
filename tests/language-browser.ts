// Real browser, in-memory demo sessions. No model or messaging service is connected.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { locales } from '../src/locales/index.ts'
import { Store, secret } from '../server/store.ts'
import { Hub } from '../server/hub.ts'
import { appFor } from '../server/app.ts'
import { preview } from '../server/preview.ts'

const store = new Store(':memory:', secret())
const hub = new Hub(store)
preview(hub)
const app = appFor(hub)
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
try {
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  const context = await browser.newContext({ locale: 'en-US', serviceWorkers: 'block' })
  context.setDefaultTimeout(5000)
  await context.route('**/*', (r) =>
    r
      .request()
      .url()
      .startsWith(url + '/')
      ? r.continue()
      : r.abort(),
  )
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const picker = page.locator('.language-picker select')
  await page.goto(url)
  await button('Sign in').waitFor()
  assert.equal(await picker.inputValue(), 'auto')
  assert.deepEqual(
    await picker
      .locator('option')
      .evaluateAll((options) => options.map((el) => (el as HTMLOptionElement).value)),
    ['auto', ...Object.keys(locales)],
  )
  // When the saved language is no longer installed, follow the browser's next supported language.
  await page.evaluate(() => {
    localStorage.setItem('egri.language.v1', 'removed')
    Object.defineProperty(navigator, 'language', { value: 'qaa', configurable: true })
    Object.defineProperty(navigator, 'languages', {
      value: ['qaa', 'zh-Hans-CN', 'en-US'],
      configurable: true,
    })
    window.dispatchEvent(new Event('languagechange'))
  })
  await button('登录').waitFor()
  await page.reload()
  await button('Sign in').waitFor()
  assert.equal(await picker.inputValue(), 'auto')
  await picker.selectOption('zh')
  await button('登录').waitFor()
  await page.reload()
  await button('登录').waitFor()
  assert.equal(await picker.inputValue(), 'zh')
  await picker.selectOption('auto')
  await button('Sign in').waitFor()
  await page.getByLabel('Personal access key').fill('invalid')
  await button('Sign in').click()
  await page.getByText('Invalid access key or disabled account').waitFor()
  await context.addCookies([{ name: 'egri', url, value: store.ticket('admin') }])
  await page.reload()
  await button('Allow once').first().waitFor()
  const draft = page.locator('.composer textarea')
  const title = '完善登录校验与单元测试'
  await page.getByText(title, { exact: true }).first().waitFor()
  await draft.fill('新建会话')
  const twin = await context.newPage()
  await twin.goto(url)
  await twin.getByRole('button', { name: 'Allow once' }).first().waitFor()
  await button('Settings').click()
  assert.equal(await picker.inputValue(), 'auto')
  await picker.selectOption('zh')
  await page.locator('html[lang="zh-CN"]').waitFor()
  await twin.getByRole('button', { name: '允许一次' }).first().waitFor()
  await page.keyboard.press('Escape')
  await button('允许一次').first().waitFor()
  await page.getByText(title, { exact: true }).first().waitFor()
  assert.equal(await draft.inputValue(), '新建会话')
  await button('设置中心').click()
  await picker.selectOption('en')
  await page.keyboard.press('Escape')
  await button('Allow once').first().waitFor()
  assert.equal(await draft.inputValue(), '新建会话')
  await twin.getByRole('button', { name: 'Allow once' }).first().waitFor()
  assert.deepEqual(errors, [])
  await context.close()
  for (const locale of ['zh-CN', 'zh-TW', 'qaa']) {
    const mobile = await browser.newPage({
      locale,
      serviceWorkers: 'block',
      viewport: { width: 390, height: 844 },
    })
    mobile.setDefaultTimeout(5000)
    const zh = locale.startsWith('zh')
    await mobile.goto(url)
    await mobile.getByRole('button', { name: zh ? '登录' : 'Sign in', exact: true }).waitFor()
    assert.equal(await mobile.locator('html').getAttribute('lang'), zh ? 'zh-CN' : 'en-US')
    const menu = mobile.locator('.language-picker select')
    assert.equal(await menu.inputValue(), 'auto')
    await menu.selectOption(zh ? 'en' : 'zh')
    await mobile.getByRole('button', { name: zh ? 'Sign in' : '登录', exact: true }).waitFor()
    assert.equal(
      await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      true,
    )
    await mobile.evaluate(() => {
      Object.defineProperty(navigator, 'language', { value: 'zh-CN', configurable: true })
      window.dispatchEvent(new Event('languagechange'))
    })
    assert.equal(await mobile.locator('html').getAttribute('lang'), zh ? 'en-US' : 'zh-CN')
    await menu.selectOption('auto')
    await mobile.locator('html[lang="zh-CN"]').waitFor()
    await mobile.evaluate(() => {
      Object.defineProperty(navigator, 'language', { value: 'en-GB', configurable: true })
      window.dispatchEvent(new Event('languagechange'))
    })
    await mobile.getByRole('button', { name: 'Sign in', exact: true }).waitFor()
    await mobile.close()
  }
  const offline = await browser.newContext({ locale: 'en-US' })
  offline.setDefaultTimeout(6000)
  const offlinePage = await offline.newPage()
  await offlinePage.goto(url)
  await offlinePage.getByRole('button', { name: 'Sign in', exact: true }).waitFor()
  await offlinePage.waitForFunction(() => navigator.serviceWorker.controller !== null)
  for (const [language, label] of [
    ['zh', '重新连接'],
    ['en', 'Reconnect'],
  ]) {
    await offlinePage.locator('.language-picker select').selectOption(language)
    await offline.setOffline(true)
    await offlinePage.reload()
    await offlinePage.getByRole('link', { name: label, exact: true }).waitFor()
    assert.equal(
      await offlinePage.locator('html').getAttribute('lang'),
      language === 'zh' ? 'zh-CN' : 'en-US',
    )
    await offline.setOffline(false)
    await offlinePage.getByRole('link', { name: label, exact: true }).click()
    await offlinePage.locator('.language-picker select').waitFor()
  }
  await offline.close()
  console.log('Language detection, sign-in, live changes, storage sync, drafts and mobile layout verified')
} finally {
  await browser.close()
  app.server.closeAllConnections()
  await app.close()
  store.db.close()
}
