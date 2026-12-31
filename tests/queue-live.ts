// Explicitly requested live agents. Uses only synthetic prompts and isolated projects.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import type { RemoteDetail } from '../shared.ts'
import { nativeAgents } from '../shared.ts'
import { withRuntime } from './runtime-server.ts'

const selected = new Set(process.argv.slice(2))
const agents = nativeAgents.filter((agent) => selected.has(agent))
if (!agents.length || agents.length !== selected.size) throw Error('请明确指定要实际调用的 CLI')
const port = process.env.EGRI_NATIVE_PORT || '43879'
const url = 'http://127.0.0.1:' + port
const temp = realpathSync(mkdtempSync(join(tmpdir(), 'egri-queue-')))
try {
  const projects = agents.map((agent) => {
    const directory = join(temp, agent)
    execFileSync('git', ['init', '-q', directory])
    return directory
  })
  await withRuntime(join(temp, 'state'), port, projects, async (token) => {
    const browser = await chromium.launch({
      channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
    })
    try {
      const results = await Promise.allSettled(
        agents.map(async (agent, i) => {
          const page = await browser.newPage({
            locale: 'zh-CN',
            viewport: agent === 'opencode' ? { width: 390, height: 844 } : { width: 1340, height: 860 },
          })
          page.setDefaultTimeout(13000)
          const errors: string[] = []
          page.on('pageerror', (e) => errors.push(e.name))
          page.on('request', (r) => {
            if (r.url().includes('/api/bridge')) errors.push('远端')
          })
          const api = async (data: object) => {
            const r = await page.request.post(url + '/api/runtime', { data })
            assert.equal(r.status(), 200)
            return r.json()
          }
          assert.ok((await page.request.post(url + '/api/login', { data: { token } })).ok())
          const { id } = await api({ op: 'spawn', agent, id: 'local', directory: projects[i] })
          const detail = (): Promise<RemoteDetail> => api({ op: 'detail', id })
          const marker = 'RLY-' + randomBytes(5).toString('hex')
          const ask =
            '记住代号 ' +
            marker +
            '，下轮会问。本轮不要提及代号，只写 20 行描写春天的短诗，每行约 18 字，最后一行仅写 FIRST-END。不要调用工具。'
          const follow = '只回复上一轮的代号并另起一行写 QUEUE-END。不要调用工具。'
          await page.goto(url + '/#remote/' + id)
          const input = page.locator('.composer textarea')
          await input.fill(ask)
          await page.locator('.submit').click()
          const enqueue = page.getByRole('button', { name: '排队', exact: true })
          await enqueue.waitFor()
          await input.fill(follow)
          await enqueue.click()
          await page.locator('.follow-ups').filter({ hasText: 'QUEUE-END' }).waitFor()
          const pending = await detail()
          assert.equal(pending.queue?.items[0].text, follow)
          assert.equal(pending.messages.filter((m) => m.role === 'user').length, 1)
          await page.reload()
          await input.waitFor()
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
          const lengths = new Set<number>()
          let d = await detail()
          for (let n = 0; n < 650 && (d.session.thinking || d.queue); n++) {
            if (d.queue?.paused) throw Error('队列意外暂停')
            const live = await page
              .locator('.assistant .answer')
              .first()
              .textContent({ timeout: 500 })
              .catch(() => '')
            if (live) lengths.add(live.length)
            await wait(200)
            d = await detail()
          }
          assert.ok(lengths.size >= 2, '首轮浏览器正文没有连续增长')
          assert.equal(d.session.thinking, false)
          assert.equal(d.queue, undefined)
          assert.ok(d.session.nativeId)
          if (pending.session.nativeId) assert.equal(d.session.nativeId, pending.session.nativeId)
          assert.deepEqual(
            d.messages.filter((m) => m.role === 'user').map((m) => m.text),
            [ask, follow],
          )
          const answers = d.messages.filter((m) => m.role === 'agent')
          assert.ok(answers.some((m) => m.text.includes('FIRST-END')))
          assert.ok(answers.at(-1)?.text.includes(marker) && answers.at(-1)?.text.includes('QUEUE-END'))
          assert.equal(d.messages.filter((m) => m.live || m.role === 'error').length, 0)
          await page.locator('.assistant .answer').filter({ hasText: 'QUEUE-END' }).waitFor()
          await page.locator('.follow-ups').waitFor({ state: 'detached' })
          assert.deepEqual(errors, [])
          console.log(
            agent,
            '真实浏览器排队、刷新、自动续接、随机代号和历史去重通过，首轮正文长度采样',
            lengths.size,
          )
          await page.close()
        }),
      )
      for (const [i, r] of results.entries())
        if (r.status === 'rejected') {
          process.exitCode = 1
          console.error(
            agents[i],
            r.reason?.name,
            r.reason?.stack?.split('\n').find((s: string) => s.includes('queue-live.ts:')),
          )
        }
    } finally {
      await browser.close()
    }
  })
} finally {
  rmSync(temp, { recursive: true, force: true })
}
