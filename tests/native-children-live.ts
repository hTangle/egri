// Explicit opt-in. The model sees only disposable fixtures. Hold the requests
// *after* each child's read, so the browser can inspect both before either exits.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { deviceModel } from './device-model.ts'
import { Hub } from '../server/hub.ts'
import { appFor } from '../server/app.ts'
import { Store, secret } from '../server/store.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { execute } from '../server/runtime/execute.ts'

assert.equal(process.env.EGRI_R15_LIVE, 'deepseek-1214')
const model = 'auto/deepseek-v4.1-flash-1214'
const tags = ['ALPHA', 'BRAVO']
function instruction(agent: string) {
  const name =
    agent === 'claude'
      ? 'Agent with run_in_background=true and subagent_type=general-purpose'
      : agent === 'codex'
        ? 'spawn_agent with the default agent, inherited model, fork_context=false'
        : 'subagent with the general agent, background mode'
  const read =
    agent === 'codex' ? 'run only cat <file> using exec_command' : 'use only the Read tool to read <file>'
  return (
    'Launch exactly TWO independent native background subagents in parallel via ' +
    name +
    '. Do this now in the same response. No model overrides. No other tools in the parent. Each child gets ONLY its own assignment below, no shared history.\n' +
    tags
      .map(
        (tag) =>
          tag +
          ' assignment: In your first response include BOTH a plain text progress marker ' +
          tag +
          '-LIVE and the tool call in the SAME response. Do not stop at the marker. You must immediately ' +
          read.replace('<file>', tag + '.txt') +
          '. Return ' +
          tag +
          '-DONE and the exact file contents. Do not delegate or change anything.',
      )
      .join('\n') +
    '\nParent: Immediately after both launches, end your turn by replying exactly PARENT-STARTED. Do not wait, poll, close, or stop either child. On later notifications report only the finished results. This is a native background-task integration test.'
  )
}
const original = process.env.XDG_DATA_HOME
const browser = await chromium.launch({ executablePath: process.env.EGRI_TEST_CHROMIUM })
try {
  for (const agent of ['codex', 'opencode', 'claude'] as const) {
    if (process.argv.length > 2 && !process.argv.slice(2).includes(agent)) continue
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-check-children-')))
    const directory = join(dir, 'sample')
    mkdirSync(directory)
    const cases = tags.map((tag) => {
      const value = randomBytes(8).toString('hex')
      writeFileSync(join(directory, tag + '.txt'), value)
      let resolve!: () => void
      const promise = new Promise<void>((done) => {
        resolve = done
      })
      const gate = { promise, resolve }
      return { tag, value, gate, arrived: false }
    })
    let calls = 0
    const gateway = await deviceModel(dir, agent, 14, 30000, async (body) => {
      calls++
      for (const c of cases)
        if (!c.arrived && body.includes(c.value)) {
          c.arrived = true
          console.log(agent, 'read', c.tag)
          await c.gate.promise
        }
    })
    process.env.XDG_DATA_HOME = join(dir, 'isolated/data')
    const token = secret()
    const store = new Store(':memory:', token)
    const runtime = new Runtime(store, {
      roots: [directory],
      files: { [agent]: gateway.cli },
      run: (file, p, out, signal) => {
        assert.equal(p.agent, agent)
        return execute(
          file,
          {
            ...p,
            model: agent === 'opencode' ? 'gateway/' + model : model,
            ...(agent === 'codex'
              ? { codexGateway: true as const }
              : agent === 'opencode'
                ? { privateTask: true as const, deviceTask: true as const }
                : {}),
          },
          out,
          signal,
        )
      },
    })
    const app = appFor(new Hub(store), { runtime, secure: false })
    const page = await browser.newPage({ locale: 'zh-CN' })
    page.setDefaultTimeout(6500)
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.name))
    let id = ''
    try {
      id = (
        (await runtime.request({
          op: 'spawn',
          agent,
          id: 'local',
          directory,
          permission: agent === 'opencode' ? 'build' : 'default',
        })) as { id: string }
      ).id
      const url = await app.listen({ host: '127.0.0.1', port: 0 })
      await page.goto(url)
      await page.getByLabel('个人访问密钥').fill(token)
      await page.getByRole('button', { name: '登录', exact: true }).click()
      const box = page.locator('.composer textarea')
      await box.waitFor()
      await page.goto(url + '/#remote/' + id)
      await box.fill(instruction(agent))
      await box.press('Enter')
      const deadline = AbortSignal.timeout(70000)
      const details = () => runtime.detail(id)
      const jobs = () => details().session.workNow?.jobs.filter((x) => x.background) ?? []
      const start = Date.now()
      while (true) {
        deadline.throwIfAborted()
        const d = details()
        for (const a of d.approvals) {
          const args = JSON.parse(a.args)
          const ok =
            a.tool === 'Bash' &&
            a.scope?.child === true &&
            args.cwd === directory &&
            cases.some(({ tag }) => {
              const cmd = 'cat ' + tag + '.txt'
              return (
                args.command === cmd ||
                ['/bin/sh', '/bin/bash', '/bin/zsh', '/usr/bin/bash', '/usr/bin/zsh'].some((bin) =>
                  ['-c', '-lc'].some((flag) => args.command === bin + ' ' + flag + " '" + cmd + "'"),
                )
              )
            })
          assert.ok(ok, 'unexpected approval ' + a.tool)
          await runtime.request({ op: 'decide', id, request: a.id, allow: true })
          console.log(agent, 'approved fixture read')
        }
        if (
          cases.every((c) => c.arrived) &&
          d.progress?.phase === 'background' &&
          d.messages.some((m) => m.role === 'agent' && !m.live && m.text.includes('PARENT-STARTED'))
        )
          break
        if ((!d.session.thinking && d.messages.length) || Date.now() - start > 30000)
          throw Error('Did not reach both child reads after primary reply')
        await sleep(80)
      }
      assert.equal(details().deadline, undefined)
      const active = jobs()
      assert.equal(active.length, 2)
      assert.ok(active.every((j) => j.kind === '子任务' && j.readable && j.state === 'running'))
      assert.equal(new Set(active.map((j) => j.id)).size, 2)
      const buttons = page.locator('.overview [aria-label="后台任务"] button.running-item')
      await buttons.nth(1).waitFor()
      await page.reload()
      await buttons.nth(1).waitFor()
      assert.equal(await buttons.count(), 2)
      assert.equal(await page.locator('.inbox [aria-label="后台任务"]').count(), 0)
      const seen = new Set<string>()
      const before = calls
      async function read(index: number) {
        await buttons.nth(index).click()
        const panel = page.getByRole('dialog', { name: '后台任务详情' })
        assert.match(await panel.locator('.job-facts').innerText(), /后台子任务 · 运行中/)
        await panel.getByRole('button', { name: '查看最新输出' }).click()
        const preview = await panel.locator('pre').innerText()
        await panel.getByRole('button', { name: '关闭', exact: true }).click()
        const matches = tags.filter((tag) => preview.includes(tag + '-LIVE'))
        assert.equal(matches.length, 1, 'missing or mixed child output')
        return matches[0]
      }
      for (let i = 0; i < 2; i++) seen.add(await read(i))
      assert.equal(seen.size, 2)
      assert.equal(calls, before)
      console.log(
        'PASS',
        agent,
        'parent finished, two children, reload, separate previews without new model calls',
      )
      for (const [index, c] of cases.entries()) {
        c.gate.resolve()
        while (jobs().length > 1 - index) {
          deadline.throwIfAborted()
          await sleep(90)
        }
        assert.equal(jobs().length, 1 - index)
        if (!index) {
          await buttons.nth(1).waitFor({ state: 'hidden' })
          assert.equal(await read(0), 'BRAVO')
          assert.equal(details().deadline, undefined)
          console.log('PASS', agent, 'second child still active')
        }
      }
      while (details().session.thinking) {
        deadline.throwIfAborted()
        await sleep(120)
      }
      await buttons.first().waitFor({ state: 'hidden' })
      const d = details()
      for (const c of cases) {
        const results = d.messages.filter(
          (m) =>
            m.step?.status === 'completed' &&
            ['Agent', '后台子任务', 'subagent'].includes(m.step.name) &&
            m.step.output?.includes(c.value),
        )
        assert.equal(results.length, 1)
        assert.ok(
          results.some((m) => m.step?.output?.includes(c.tag + '-DONE')),
          'missing child result ' + c.tag,
        )
        assert.ok(
          results.every(
            (m) => !cases.some((other) => other !== c && m.step?.output?.includes(other.value)),
          ),
          'mixed results',
        )
      }
      assert.ok(!d.messages.some((m) => m.role === 'error'))
      assert.equal(runtime.activeCounts().background, 0)
      assert.deepEqual(errors, [])
      gateway.assertUsed()
      console.log('PASS', agent, 'two final outputs, no remaining jobs', Date.now() - start, 'ms')
    } catch (e) {
      if (id) {
        const d = runtime.detail(id)
        console.log(
          'STATE',
          agent,
          d.progress?.phase,
          JSON.stringify(d.session.workNow?.jobs?.map((j) => [j.kind, j.title, j.readable, j.state])),
          d.approvals.map((a) => a.tool).join(),
        )
        console.log(
          'RESULTS',
          JSON.stringify(
            d.messages
              .filter((m) => m.role !== 'user')
              .map((m) => [
                m.role,
                m.step?.name,
                m.step?.status,
                m.role === 'agent' ? m.text.slice(0, 60) : undefined,
              ]),
          ),
        )
      }
      throw e
    } finally {
      for (const c of cases) c.gate.resolve()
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
