// No channel credentials. A CLI name explicitly opts into two live turns.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { nativeAgents } from '../shared.ts'
import { appFor } from '../server/app.ts'
import { Hub } from '../server/hub.ts'
import { Store, secret } from '../server/store.ts'
import { selectCodex } from '../server/local-codex.ts'
import { Runtime } from '../server/runtime/manager.ts'

const live = nativeAgents.find((name) => name === process.argv[2])
if (process.argv.length > 2 && (!live || process.argv.length !== 3)) throw Error('请指定一个原生 CLI')
const agent = live || 'claude'
const marker = 'Q-' + randomBytes(4).toString('hex')
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-force-')))
const token = secret()
const store = new Store(':memory:', token)
const runtime = new Runtime(store, {
  roots: [dir],
  files: {
    [agent]:
      live === 'codex'
        ? selectCodex(process.env.PATH ?? '', process.env.EGRI_CODEX_BIN).file
        : live || 'test-cli',
  },
  run: live
    ? undefined
    : async (_, p, out, signal) => {
        out.native('test-thread')
        if (!p.nativeId) {
          out.ask('first', 'Write', { file: 'a' }, () => assert.fail('不应通过旧审批'))
          return new Promise((resolve) =>
            signal.addEventListener('abort', () => resolve('中断'), { once: true }),
          )
        }
        out.finish('reply', marker)
      },
})
const app = appFor(new Hub(store), { runtime })
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
try {
  execFileSync('git', ['init', '-q', dir])
  const { id } = runtime.request({
    op: 'spawn',
    id: 'local',
    directory: dir,
    agent,
    permission: agent === 'codex' ? 'read-only' : agent === 'opencode' ? 'plan' : 'default',
    model: live ? process.env.EGRI_TEST_MODEL : undefined,
  }) as { id: string }
  const detail = () => runtime.detail(id)
  const address = await app.listen({ host: '127.0.0.1', port: 0 })
  const page = await browser.newPage({
    locale: 'zh-CN',
    viewport: { width: live === 'codex' ? 1280 : 390, height: 844 },
  })
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.name))
  page.setDefaultTimeout(10000)
  assert.ok((await page.request.post(address + '/api/login', { data: { token } })).ok())
  await page.goto(address + '/#remote/' + id)
  const input = page.locator('.composer textarea')
  const first = '记住代号 ' + marker + '。直接写 20 行关于海洋的短诗，每行 16 字，不提代号，不调用工具。'
  const later = '暂留这条，不调用工具。'
  const urgent = '停止写诗。只回复我上一条消息里的代号，不调用工具。'
  await input.fill(first)
  await page.locator('.submit').click()
  for (const text of [later, urgent]) {
    await input.fill(text)
    await page.getByRole('button', { name: '排队', exact: true }).click()
    await page.locator('.follow-ups li').filter({ hasText: text }).waitFor()
  }
  const force = page.getByRole('button', { name: '中断并发送', exact: true })
  const check = async (fn: () => boolean) => {
    for (let n = 0; n < 800; n++) {
      if (fn()) return
      await wait(100)
    }
    throw Error('等待测试会话超时')
  }
  await check(() => !!detail().session.nativeId || !detail().session.thinking)
  const started = Date.now()
  await check(
    () =>
      !detail().session.thinking ||
      (!!live && Date.now() - started > 3000) ||
      !!detail().approvals.length ||
      detail().messages.some((m) => m.live && m.text),
  )
  const before = detail()
  assert.ok(before.session.nativeId && before.session.thinking, '没有可中断的原生轮次')
  assert.ok(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth <= innerWidth &&
        [...document.querySelectorAll('.follow-ups li')].every((el) => el.scrollWidth <= el.clientWidth),
    ),
  )
  async function choose(accept: boolean) {
    const response = page.waitForEvent('dialog').then(async (d) => {
      const preview = d.message()
      await (accept ? d.accept() : d.dismiss())
      assert.ok(preview.includes(urgent) && preview.includes('中断'))
    })
    await Promise.all([force.nth(1).click(), response])
  }
  if (!live) {
    await choose(false)
    assert.equal(detail().session.runningTurn, before.session.runningTurn)
    assert.equal(detail().queue!.revision, before.queue!.revision)
    await page.locator('.review-card').waitFor()
  }
  await choose(true)
  await page.locator('.follow-ups.held').waitFor()
  await check(
    () => !detail().session.thinking && detail().messages.filter((m) => m.role === 'user').length >= 2,
  )
  const after = detail()
  assert.equal(after.session.nativeId, before.session.nativeId)
  assert.deepEqual(
    after.messages.filter((m) => m.role === 'user').map((m) => m.text),
    [first, urgent],
  )
  assert.equal(after.messages.filter((m) => m.role === 'error').length, 1)
  assert.ok(after.messages.at(-1)?.text.includes(marker), '未召回原生会话的代号')
  assert.ok(after.queue?.paused && after.queue.items.length === 1 && after.queue.items[0].text === later)
  assert.equal(after.approvals.length, 0)
  assert.deepEqual(
    store.db
      .prepare('SELECT state FROM calls ORDER BY rowid')
      .all()
      .map((row) => row.state),
    ['interrupted', 'done'],
  )
  await page.reload()
  const immediate = page.getByRole('button', { name: '立即发送', exact: true })
  await immediate.first().waitFor()
  if (!live) {
    await page.setViewportSize({ width: 1280, height: 800 })
    await immediate.first().click()
    await page.locator('.follow-ups').waitFor({ state: 'detached' })
    assert.equal(detail().messages.filter((m) => m.role === 'user' && m.text === later).length, 1)
  }
  assert.deepEqual(errors, [])
  console.log(live || '离线浏览器', '立即发送通过，沿用会话、召回代号、其余暂停、刷新无重复')
} finally {
  await browser.close()
  await app.close()
  store.db.close()
  rmSync(dir, { recursive: true, force: true })
}
