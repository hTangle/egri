// Opt in on an isolated Linux host. Only the local DeepSeek 1214 transport is allowed.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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
const agent = process.argv[2]
assert.ok(agent === 'claude' || agent === 'codex' || agent === 'opencode')
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-verify-idle-')))
const directory = join(dir, 'sample')
const command = 'bash verify.sh'
const original = process.env.XDG_DATA_HOME
const token = secret()
const store = new Store(':memory:', token)
let gateway: Awaited<ReturnType<typeof deviceModel>> | undefined
let runtime: Runtime | undefined
let app: ReturnType<typeof appFor> | undefined
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
try {
  mkdirSync(directory)
  writeFileSync(
    join(directory, 'verify.sh'),
    "set -eu\nprintf '%014000d' 0\nsleep 67\nprintf 'IDLE_OK\\n'\n",
  )
  gateway = await deviceModel(dir, agent, 8, 45000)
  process.env.XDG_DATA_HOME = join(dir, 'isolated/data')
  const rt = (runtime = new Runtime(store, {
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
  }))
  app = appFor(new Hub(store), { runtime, secure: false })
  const { id } = (await rt.request({
    op: 'spawn',
    id: 'local',
    directory,
    agent,
    permission: agent === 'opencode' ? 'build' : 'default',
  })) as { id: string }
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  browser = await chromium.launch({ executablePath: process.env.EGRI_TEST_CHROMIUM })
  const page = await browser.newPage({
    locale: 'zh-CN',
    viewport: { width: 1440, height: 950 },
    serviceWorkers: 'block',
  })
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.name))
  page.setDefaultTimeout(8000)
  await page.goto(url)
  await page.getByLabel('个人访问密钥').fill(token)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  const box = page.locator('.composer textarea')
  await box.waitFor()
  await page.goto(url + '/#remote/' + id)
  await box.fill(
    'Run exactly one foreground shell command `bash verify.sh`. Wait for completion. Use timeout 110000 ms or yield_time_ms 90000 where supported. No other commands, tools or retries. Reply only IDLE_OK on success.',
  )
  await box.press('Enter')
  const limit = AbortSignal.timeout(145000)
  let start = 0,
    confirmed = false,
    approved = false
  const state = page.locator('.overview .turn-activity')
  while (true) {
    limit.throwIfAborted()
    const d = rt.detail(id)
    for (const a of d.approvals) {
      const c = JSON.parse(a.args).command
      console.log(agent, 'approval', a.tool)
      assert.ok(
        !approved &&
          ['Bash', 'shell', 'bash', 'execute'].includes(a.tool) &&
          (c === command ||
            ['/usr/bin/bash', '/bin/bash', '/usr/bin/zsh', '/bin/zsh'].some(
              (s) => c === s + " -lc '" + command + "'",
            )),
      )
      approved = true
      await rt.request({ op: 'decide', id, request: a.id, allow: true })
    }
    if ((d.progress?.executing || d.progress?.background) && !start && !d.approvals.length) {
      start = Date.now()
      console.log(agent, 'active', d.progress.executing, d.progress.background)
      await state.waitFor()
      assert.match(await state.innerText(), /上次有效进展/)
    }
    if (start && Date.now() - start > 61000 && !confirmed) {
      assert.ok(d.session.thinking && !d.deadline && (d.progress?.executing || d.progress?.background))
      await page.reload()
      await state.waitFor()
      const label = await state.innerText()
      assert.match(label, /本轮已运行/)
      console.log(agent, 'after silence', label.replaceAll('\n', ' '))
      confirmed = true
    }
    if (!d.session.thinking && d.messages.length) {
      const rows = d.messages.filter((m) => m.step)
      console.log(
        agent,
        'result',
        d.messages.map((m) => m.step?.status ?? m.role).join(','),
        'approved',
        approved,
      )

      assert.ok(confirmed)
      assert.ok(!d.messages.some((m) => m.role === 'error'))
      assert.ok(rows.some((m) => m.step?.status === 'completed'))
      const sizes = rows.map((m) =>
        m.stepPreview === undefined ? m.step?.output : rt.request({ op: 'stepDetail', id, seq: m.seq }),
      )
      const outputs = await Promise.all(sizes)
      const strings = outputs.map((o) =>
        typeof o === 'string' ? o : ((o as { output?: string })?.output ?? ''),
      )
      console.log(
        agent,
        'preview lengths',
        strings.map((s) => s.length),
        'truncated',
        strings.some((s) => s.includes('已截断')),
      )
      assert.ok(strings.some((s) => s.includes('已截断')))
      break
    }
    await delay(150)
  }
  await state.waitFor({ state: 'hidden' })
  assert.deepEqual(errors, [])
  assert.deepEqual(rt.activeCounts(), { running: 0, background: 0 })
  gateway.assertUsed()
  console.log('PASS', agent, Date.now() - start)
} finally {
  await browser?.close()
  await runtime?.shutdown()
  await app?.close()
  store.db.close()
  if (original === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = original
  try {
    await gateway?.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
