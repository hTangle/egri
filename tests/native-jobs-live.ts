// Opt-in, loopback-only browser and native CLI exercise. No production store or workspace.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { deviceModel } from './device-model.ts'
import { Hub } from '../server/hub.ts'
import { appFor } from '../server/app.ts'
import { Store, secret } from '../server/store.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { execute } from '../server/runtime/execute.ts'

assert.equal(process.env.EGRI_R15_LIVE, 'deepseek-1214')
const model = 'auto/deepseek-v4.1-flash-1214'
const long = process.argv.includes('--long')
const command = 'sleep 3 && echo EGRI_BEGIN && sleep ' + (long ? 65 : 11) + ' && echo EGRI_END'
const input =
  'Use your native background shell tool once to run exactly this command: ' +
  command +
  ' . Use background true or the lowest yield_time_ms (100ms) supported to return immediately. No other tool calls, do not poll. Reply START as soon as you launch it.'
const browser = await chromium.launch({ executablePath: process.env.EGRI_TEST_CHROMIUM })
const original = process.env.XDG_DATA_HOME
try {
  for (const agent of ['codex', 'opencode'] as const) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-verify-jobs-')))
    const directory = join(dir, 'sample')
    mkdirSync(directory)
    const gateway = await deviceModel(dir, agent, 7, 25000)
    process.env.XDG_DATA_HOME = join(dir, 'isolated/data')
    const token = secret()
    const store = new Store(':memory:', token)
    const hub = new Hub(store)
    if (long)
      store.accounts.put({
        ...store.accounts.get('admin')!,
        timeouts: { ...store.timeouts, codingIdleMinutes: 1 },
      })
    if (long) assert.equal(store.timeouts.codingIdleMinutes, 1)
    const runtime = new Runtime(store, {
      roots: [directory],
      files: { [agent]: gateway.cli },
      run: (file, p, out, signal) => {
        assert.equal(p.agent, agent)
        return execute(
          file,
          {
            ...p,
            model: agent === 'codex' ? model : 'gateway/' + model,
            codexGateway: agent === 'codex' ? true : undefined,
            privateTask: true,
            deviceTask: true,
          },
          out,
          signal,
        )
      },
    })
    const app = appFor(hub, { runtime, secure: false })
    const page = await browser.newPage()
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.name))
    page.setDefaultTimeout(9000)
    try {
      const { id } = (await runtime.request({
        op: 'spawn',
        agent,
        id: 'local',
        directory,
        permission: agent === 'codex' ? 'default' : 'build',
      })) as { id: string }
      const url = await app.listen({ host: '127.0.0.1', port: 0 })
      await page.goto(url)
      await page.getByLabel('个人访问密钥').fill(token)
      await page.getByRole('button', { name: '登录', exact: true }).click()
      await page.locator('.composer textarea').waitFor()
      await page.goto(url + '/#remote/' + id)
      const box = page.locator('.composer textarea')
      await box.fill(input)
      await box.press('Enter')
      console.log('sent', agent)
      const deadline = AbortSignal.timeout(long ? 95000 : 46000)
      let approved = false
      let start = 0
      const details = () => runtime.detail(id)
      while (true) {
        deadline.throwIfAborted()
        const d = details()
        const a = d.approvals[0]
        if (a) {
          const c = JSON.parse(a.args).command
          assert.ok(
            !approved &&
              ['Bash', 'shell'].includes(a.tool) &&
              (c === command ||
                ['/usr/bin/zsh', '/bin/zsh', '/usr/bin/bash', '/bin/bash'].some(
                  (s) => c === s + " -lc '" + command + "'",
                )),
          )
          approved = true
          await runtime.request({ op: 'decide', id, request: a.id, allow: true })
        }
        if (d.progress?.background && !start) start = Date.now()
        if (start && d.messages.some((m) => m.role === 'agent' && !m.live && m.text.includes('START')))
          break
        if (!d.session.thinking && d.messages.length)
          throw Error('early end ' + d.messages.map((m) => m.role + ' ' + m.step?.status).join(','))
        await delay(100)
      }
      assert.equal(details().deadline, undefined)
      assert.equal(runtime.activeCounts().background, 1)
      await page.reload()
      const item = page.locator('.side-running .running-item')
      await item.waitFor()
      assert.equal(await item.count(), 1)
      assert.ok(!(await item.innerText()).includes(directory))
      await item.click()
      await page.locator('.session-jobs .running-item').first().waitFor()
      await box.press('ArrowUp')
      assert.equal(await box.inputValue(), input)
      await box.press('ArrowDown')
      assert.equal(await box.inputValue(), '')
      await box.fill('keep my draft')
      await box.press('ArrowUp')
      assert.equal(await box.inputValue(), 'keep my draft')
      await box.fill('')
      await page.locator('.job-line button[aria-label^="查看任务详情"]').first().click()
      const panel = page.getByRole('dialog', { name: '后台任务详情' })
      await panel.getByRole('button', { name: '查看最新输出' }).click()
      while (!(await panel.locator('pre').innerText()).includes('EGRI_BEGIN')) {
        deadline.throwIfAborted()
        await delay(500)
        await panel.getByRole('button', { name: '刷新输出' }).click()
      }
      await panel.getByRole('button', { name: '关闭', exact: true }).click()
      console.log('PASS', agent, 'main answer, reload, native sidebar, history, live output')
      if (long) {
        await delay(Math.max(0, 61500 - (Date.now() - start)))
        assert.equal(runtime.activeCounts().background, 1)
        assert.ok(await item.isVisible())
        console.log('PASS', agent, 'survived idle deadline')
      }
      while (details().session.thinking) {
        deadline.throwIfAborted()
        await delay(200)
      }
      await item.waitFor({ state: 'hidden' })
      assert.equal(runtime.activeCounts().background, 0)
      const messages = details().messages
      assert.equal(messages.filter((m) => m.role === 'user').length, 1)
      assert.ok(messages.some((m) => m.step?.status === 'completed' && m.step.output?.includes('EGRI_END')))
      assert.ok(!messages.some((m) => m.role === 'error'))
      // Add another previously sent input to this throwaway history without another model call.
      const second = 'a prior message\nwith two lines'
      const save = store.db.prepare('INSERT INTO runtime_messages(session,json) VALUES(?,?)')
      for (const m of [
        { text: second },
        { text: 'generated', scheduled: true },
        { text: 'external', source: 'feishu' },
      ])
        save.run(id, JSON.stringify({ role: 'user', id: crypto.randomUUID(), time: Date.now(), ...m }))
      await page.reload()
      await box.press('ArrowUp')
      assert.equal(await box.inputValue(), second)
      await box.press('ArrowUp')
      assert.equal(await box.inputValue(), input)
      await box.press('ArrowDown')
      assert.equal(await box.inputValue(), second)
      await box.press('End')
      await box.press('x')
      const edited = await box.inputValue()
      await box.press('ArrowUp')
      assert.equal(await box.inputValue(), edited)
      console.log('PASS', agent, 'multiline history, skip external and scheduled, keep edits')
      assert.deepEqual(errors, [])
      gateway.assertUsed()
      console.log('PASS', agent, 'exit output, no remaining jobs', Date.now() - start)
    } finally {
      await page.close()
      await runtime.shutdown()
      await app.close()
      store.db.close()
      await gateway.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }
} finally {
  if (original === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = original
  await browser.close()
}
