// Calls real models in an isolated repository. Never approves unexpected tool requests.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { writeFileSync, existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { chromium } from 'playwright-core'
import { nativeAgents } from '../shared.ts'
import { selectCodex } from '../server/local-codex.ts'
import { appFor } from '../server/app.ts'
import { Hub } from '../server/hub.ts'
import { Store, secret } from '../server/store.ts'
import { Runtime } from '../server/runtime/manager.ts'

const agents = process.argv.slice(2)
assert.ok(
  agents.every((name) => nativeAgents.some((a) => a === name)),
  '请指定 claude、codex 或 opencode',
)
const base = realpathSync(mkdtempSync(join(tmpdir(), 'egri-activity-')))
const directory = join(base, 'workspace')
execFileSync('git', ['init', '-q', directory])
const token = secret()
const store = new Store(':memory:', token)
const hub = new Hub(store)
const runtime = new Runtime(store, {
  roots: [directory],
  files: {
    codex: selectCodex(process.env.PATH ?? '', process.env.EGRI_CODEX_BIN).file,
    claude: 'claude',
    opencode: 'opencode',
  },
})
const app = appFor(hub, { secure: false, runtime })
const url = await app.listen({ port: 0, host: '127.0.0.1' })
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
try {
  for (const agent of nativeAgents) {
    if (agents.length && !agents.includes(agent)) continue
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1350, height: 820 } })
    const issues: string[] = []
    page.on('pageerror', (e) => issues.push(e.name))
    page.on('request', (r) => {
      if (r.url().includes('/api/bridge')) issues.push('unexpected 远端')
    })
    page.setDefaultTimeout(18000)
    const shot = async (name: string) => {
      if (process.env.EGRI_ACTIVITY_SHOTS)
        await page.screenshot({ path: join(process.env.EGRI_ACTIVITY_SHOTS, agent + '-' + name + '.png') })
    }
    const btn = (name: string) => page.getByRole('button', { name, exact: true })
    const seed = 'RLY-' + randomBytes(4).toString('hex')
    writeFileSync(join(directory, 'note.txt'), seed + '\n')
    const { id } = runtime.request({
      op: 'spawn',
      id: 'local',
      directory,
      agent,
      permission: agent === 'codex' ? 'read-only' : 'default',
    }) as { id: string }
    const detail = () => runtime.detail(id)
    try {
      await page.goto(url)
      await page.getByLabel('个人访问密钥').fill(token)
      await btn('登录').click()
      await btn('新建会话').first().waitFor()
      await page.goto(url + '/#remote/' + id)
      const input = page.locator('.composer textarea')
      await input.fill(
        '请实际调用一次 Bash 或 shell 工具，命令为 cat note.txt。等待工具返回后，原样回复文件中的项目编号。不要展示命令或代码块，不执行其他命令，不修改文件，不联网。',
      )
      await btn('发送').click()
      const end = Date.now() + 90000
      const phases = new Set<string>()
      while (Date.now() < end) {
        const state = detail()
        if (agent === 'claude' && state.progress) {
          const label = await page.locator('.run-progress [role="status"]').allTextContents()
          for (const text of label) phases.add(text)
        }
        if (state.approvals.length) {
          const { command } = JSON.parse(state.approvals[0].args)
          assert.ok(command === 'cat note.txt', '出现额外操作')
          await page.locator('.review-buttons .primary').click()
        }
        if (!state.session.thinking && state.messages.length) break
        await new Promise((r) => setTimeout(r, 100))
      }
      const state = detail()
      if (agent === 'claude') {
        console.log('浏览器观察到的执行阶段', [...phases])
        assert.ok(phases.size > 0)
        await page.locator('.run-progress').waitFor({ state: 'hidden' })
      }
      const u = state.usage
      assert.ok(
        !state.session.thinking && state.messages.some((m) => m.role === 'agent' && m.text.includes(seed)),
      )
      assert.equal(state.messages.filter((m) => m.step).length, 1)
      const step = state.messages.find((m) => m.step)?.step
      assert.ok(step?.command?.includes('cat note.txt') && step.output?.includes(seed))
      assert.equal(step?.status, 'completed')
      assert.ok(u?.input && u.output && u.limit && u.context && u.cacheRead != null)
      assert.equal(u.cumulative?.turns, 1)
      await page.locator('.step-line').click()
      await page.locator('.step-block pre').filter({ hasText: seed }).waitFor()
      await shot('step')
      await page.locator('.usage-summary').click()
      const panel = page.locator('.usage-panel')
      await panel.locator('.usage-row').filter({ hasText: '缓存读取' }).waitFor()
      assert.ok((await panel.innerText()).includes(u.limit.toLocaleString('en-US')))
      await shot('usage')
      await page.keyboard.press('Escape')
      await panel.waitFor({ state: 'hidden' })
      await page.reload()
      await page.setViewportSize({ width: 390, height: 820 })
      await page.locator('.step-line').click()
      await page.locator('.step-block pre').filter({ hasText: seed }).waitFor()
      await page.locator('.usage-summary').click()
      await panel.waitFor()
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      await shot('mobile')
      if (agent === 'claude') {
        // Reproduce a pre-upgrade row in this temporary DB, then read the actual CLI transcript.
        const old = state.messages.find((m) => m.step)!
        store.db
          .prepare("UPDATE runtime_messages SET json=json_remove(json,'$.step') WHERE session=? AND seq=?")
          .run(id, old.seq!)
        await page.reload()
        await page.locator('.step-toggle').click()
        await page.locator('.step-line').click()
        await page.locator('.step-block pre').filter({ hasText: seed }).waitFor()
        assert.equal(detail().messages.find((m) => m.seq === old.seq)?.step, undefined)
        await shot('recovered')
      }
      assert.deepEqual(issues, [])
      console.log(
        agent,
        '命令、输出、用量、缓存、上下文、刷新和移动端通过，分类数',
        u.breakdown?.length ?? 0,
      )
    } catch (e) {
      await shot('failure')
      const d = detail()
      console.error(
        agent,
        e instanceof Error
          ? [e.name, e.stack?.split('\n').find((l) => l.includes('activity-live.ts:'))]
          : 'error',
        d.messages.map((x) => [x.role, x.step?.status, !!x.step?.output]),
        Object.keys(d.usage ?? {}),
      )
      process.exitCode = 1
    } finally {
      await page.close()
    }
  }
} finally {
  await browser.close()
  app.server.closeAllConnections()
  await app.close()
  store.db.close()
  rmSync(base, { recursive: true, force: true })
}
