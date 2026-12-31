import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { Hub } from '../server/hub.ts'
import { secret, Store } from '../server/store.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { appFor } from '../server/app.ts'
import type { RemoteDetail } from '../shared.ts'
const live = process.argv.includes('--live')
const model = process.env.EGRI_TEST_CLAUDE_MODEL
if (live) assert(model)
const directory = realpathSync(mkdtempSync(join(tmpdir(), 'egri-files-browser-')))
const path = join(directory, 'notes.md')
const before = '未提交的文字 ' + crypto.randomUUID() + '\n'
writeFileSync(path, before)
const token = secret()
const store = new Store(':memory:', token)
const runtime = new Runtime(store, {
  roots: [directory],
  files: { claude: 'claude' },
  snapshots: true,
  run: live
    ? undefined
    : async (_file, _prompt, out) => {
        writeFileSync(path, 'UPDATED-P0\n')
        out.finish('a', 'DONE')
        return undefined
      },
})
const app = appFor(new Hub(store), { runtime })
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
try {
  const { id } = runtime.request({
    op: 'spawn',
    id: 'local',
    agent: 'claude',
    directory,
    permission: 'acceptEdits',
    model,
  }) as { id: string }
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } })
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.name))
  page.setDefaultTimeout(9000)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await page.goto(url + '/#remote/' + id)
  await page.getByLabel('个人访问密钥').fill(token)
  await button('登录').click()
  const input = page.locator('.composer textarea')
  await input.fill(
    '只读写当前临时目录中的 notes.md，用 Read 和 Edit 将全部内容换成 UPDATED-P0 一行。不得操作其他文件、执行命令或调用子代理。只回复 DONE。',
  )
  await input.press('Enter')
  const detail = () => runtime.request({ op: 'detail', id }) as RemoteDetail
  for (let i = 0; i < (live ? 850 : 50); i++) {
    const d = detail()
    if (d.messages.length && !d.session.thinking) break
    await sleep(100)
  }
  assert.equal(readFileSync(path, 'utf8').trim(), 'UPDATED-P0')
  const toggle = page.getByTitle('会话详情', { exact: true })
  if ((await toggle.getAttribute('aria-pressed')) !== 'true') await toggle.click()
  await button('按轮查看与恢复').click()
  await page.locator('.turn-file').filter({ hasText: 'notes.md' }).click()
  const diff = await page.locator('.turn-files pre').innerText()
  assert(diff.includes(before.trim()) && diff.includes('UPDATED-P0'))
  await page.setViewportSize({ width: 390, height: 780 })
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  page.once('dialog', (d) => d.accept())
  await button('恢复到本轮开始前').click()
  await page.getByText('已恢复 notes.md', { exact: true }).waitFor()
  assert.equal(readFileSync(path, 'utf8'), before)
  assert.deepEqual(errors, [])
  console.log(live ? 'Claude Code' : 'fixture', 'Chrome 写入、快照、窄屏预览、恢复未提交内容通过')
} finally {
  await browser.close()
  await app.close()
  store.db.close()
  rmSync(directory, { recursive: true, force: true })
}
