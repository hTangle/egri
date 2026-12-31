// One live task only when explicitly given a CLI. Never connect to a messaging service.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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

const live = nativeAgents.find((a) => a === process.argv[2])
const textOnly = live === 'claude' && process.argv[3] === '--text'
if (process.argv.length > 2 && (!live || process.argv.length !== (textOnly ? 4 : 3)))
  throw Error('请指定一个 CLI')
const agent = live || 'codex'
const file =
  live === 'codex'
    ? selectCodex(process.env.PATH ?? '', process.env.EGRI_CODEX_BIN).file
    : live || 'offline-test'
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-insert-')))
const token = secret()
const store = new Store(':memory:', token)
const code = 'FIRST-' + randomUUID().slice(0, 6)
const marker = 'EXTRA-' + randomUUID().slice(0, 6)
const first = textOnly
  ? '禁止使用工具。请先写出代号 ' + code + '，再分十二行简短解释四季的变化。'
  : '请先用工具读取当前目录下唯一的 code.txt，禁止修改文件和联网。读完只输出原文件代号，若我有补充要求也一并执行。'
const more = textOnly
  ? '禁止使用工具。请只输出上一条消息的完整代号和 ' + marker + '。'
  : '补充要求：请在文件代号后另加 ' + marker + '，只输出这两个代号。'
const runtime = new Runtime(store, {
  roots: [dir],
  files: { [agent]: file },
  run: live
    ? undefined
    : async (_, p, out, signal) => {
        out.native('native')
        out.steering?.((item, settle) => {
          assert.equal(item.text, more)
          settle('accepted')
        })
        return new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve('abort'), { once: true })
          out.ask('approval', 'Read', { path: 'code.txt' }, (allow) => {
            if (allow) out.finish('msg', code + ' ' + marker)
            resolve(undefined)
          })
        })
      },
})
const app = appFor(new Hub(store), { runtime })
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
try {
  execFileSync('git', ['init', '-q', dir])
  writeFileSync(join(dir, 'code.txt'), code)
  const { id } = runtime.request({
    op: 'spawn',
    id: 'local',
    directory: dir,
    agent,
    model: live ? process.env.EGRI_TEST_MODEL : undefined,
    ...(!live ? { confirmFullAccess: true as const } : {}),
    permission: !live
      ? 'full-access'
      : agent === 'codex'
        ? 'read-only'
        : agent === 'opencode'
          ? 'plan'
          : 'default',
  }) as { id: string }
  if (live === 'codex') runtime.request({ op: 'change', id, field: 'effort', value: 'low' })
  const detail = () => runtime.detail(id)
  const address = await app.listen({ host: '127.0.0.1', port: 0 })
  const page = await browser.newPage({
    locale: 'zh-CN',
    viewport: { width: agent === 'claude' ? 1280 : 390, height: 844 },
  })
  page.setDefaultTimeout(12000)
  const errors: string[] = []
  page.on('dialog', (d) => {
    errors.push('unexpected interrupt prompt')
    void d.dismiss()
  })
  page.on('pageerror', (e) => errors.push(e.name))
  assert.ok((await page.request.post(address + '/api/login', { data: { token } })).ok())
  await page.goto(address + '/#remote/' + id)
  const input = page.locator('.composer textarea')
  await input.fill(first)
  await page.locator('.submit').click()
  const enqueue = page.getByRole('button', { name: '排队', exact: true })
  await enqueue.waitFor()
  const send = (text: string) =>
    runtime.request({ op: 'send', delivery: 'queue', id, text, ...(!live ? { fullAccess: true } : {}) })
  send('留在队列')
  const q = detail().queue!
  runtime.request({ op: 'queue', action: 'pause', id, revision: q.revision })
  await input.fill(more)
  await enqueue.click()
  const chosen = page.locator('.follow-ups li').filter({ hasText: marker })
  const insert = chosen.getByRole('button', { name: '插入本轮', exact: true })
  await insert.waitFor()
  if (textOnly)
    await page.locator('.assistant').filter({ hasText: code }).first().waitFor({ timeout: 45000 })
  const before = detail()
  assert.ok(before.session.runningTurn)
  assert.ok(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth <= innerWidth &&
        [...document.querySelectorAll('.follow-ups li')].every((el) => el.scrollWidth <= el.clientWidth),
    ),
  )
  await insert.click()
  if (!live) {
    await chosen.waitFor({ state: 'detached' })
    assert.equal(before.approvals[0].id, detail().approvals[0].id)
    await page.getByRole('button', { name: '允许一次' }).click()
  }
  for (let i = 0; i < 900 && detail().session.thinking; i++) await wait(100)
  const after = detail()
  assert.ok(!after.session.thinking, '测试轮次超时')
  const user = after.messages.filter((m) => m.role === 'user')
  const last = after.messages.at(-1)
  if (textOnly)
    assert.equal(
      after.messages.some((m) => m.step),
      false,
    )
  console.log(live || 'offline', {
    user: user.length,
    tool: after.messages.some((m) => m.step),
    received: user[1]?.steeredInto === before.session.runningTurn,
    first: last?.text.includes(code),
    extra: last?.text.includes(marker),
    pending: after.queue?.steering?.state,
    queue: after.queue?.items.length,
  })
  assert.equal(after.session.nativeId, before.session.nativeId)
  assert.deepEqual(
    user.map((m) => m.text),
    [first, more],
  )
  assert.equal(user[1].steeredInto, user[0].id)
  assert.ok(last?.role === 'agent' && last.text.includes(marker) && last.text.includes(code))
  assert.ok(
    after.queue?.paused && after.queue.items.length === 1 && after.queue.items[0].text === '留在队列',
  )
  assert.deepEqual(
    store.db
      .prepare('SELECT state FROM calls ORDER BY rowid')
      .all()
      .map((row) => row.state),
    ['done'],
  )
  assert.equal(after.messages.filter((m) => m.role === 'error').length, 0)
  if (live) {
    const synced = (await runtime.request({ op: 'syncNative', id })) as { added: number }
    assert.equal(synced.added, 0, '同步原生历史不应补写重复消息')
    console.log('原生历史一致')
  }
  const loaded = page.waitForResponse(
    (r) => r.url().endsWith('/api/runtime') && r.request().postDataJSON()?.op === 'detail',
  )
  await page.reload()
  await loaded
  await page.getByText(/本轮追加/).waitFor()
  assert.equal(await page.locator('.me .bubble').filter({ hasText: marker }).count(), 1)
  await wait(250)
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
  await app.close()
  store.db.close()
  rmSync(dir, { recursive: true, force: true })
}
