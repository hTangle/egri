// Exercise the distributed ZIP outside the checkout, with no real accounts or agent tasks.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { parseEnv } from 'node:util'
import { chromium } from 'playwright-core'

const archive = resolve('artifacts/egri-portable.zip')
const hash = createHash('sha256').update(readFileSync(archive)).digest('hex')
assert.equal(readFileSync(archive + '.sha256', 'utf8'), hash + '  egri-portable.zip\n')
const root = mkdtempSync('/tmp/egri-zip-')
const app = join(root, 'test folder', 'Egri')
const stamp = join(app, 'node_modules/.egri-ready')
const bin = join(root, 'bin')

async function launch(restart: boolean) {
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const address = socket.address()
  assert(address && typeof address !== 'string')
  socket.close()
  await once(socket, 'close')
  const url = 'http://127.0.0.1:' + address.port
  const child = spawn(
    join(app, restart ? 'Start Egri.command' : 'egri'),
    restart ? ['sample project'] : [],
    {
      cwd: root,
      env: {
        HOME: root,
        PATH: bin + ':/usr/bin:/bin',
        EGRI_NATIVE_PORT: String(address.port),
        EGRI_NATIVE_HOME: 'state',
        EGRI_OPEN_BROWSER: '0',
        npm_config_cache: process.env.npm_config_cache,
        npm_config_prefer_offline: 'true',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    },
  )
  let log = ''
  child.stdout.on('data', (data) => (log += data))
  child.stderr.on('data', (data) => (log += data))
  const closed = once(child, 'close')
  try {
    const deadline = Date.now() + 180_000
    while (!log.includes(url)) {
      if (child.exitCode !== null || child.signalCode || Date.now() > deadline) throw Error(log)
      await wait(100)
    }
    assert.equal(log.includes('Installing Egri runtime'), !restart)
    assert.equal((await fetch(url + '/health')).status, 200)
    const { ADMIN_KEY } = parseEnv(readFileSync(join(root, 'state/.env'), 'utf8'))
    assert(ADMIN_KEY && !log.includes(ADMIN_KEY))
    const browser = await chromium.launch({
      channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
    })
    try {
      const page = await browser.newPage({ serviceWorkers: 'block' })
      await page.route('**/*', (r) =>
        r
          .request()
          .url()
          .startsWith(url + '/')
          ? r.continue()
          : r.abort(),
      )
      page.setDefaultTimeout(8000)
      await page.goto(url)
      await page.fill('#login-key', ADMIN_KEY)
      await page.click('.login .primary')
      await page.locator('.workspace .desk').waitFor()
    } finally {
      await browser.close()
    }
    return ADMIN_KEY
  } finally {
    if (child.pid && child.exitCode === null && !child.signalCode) {
      process.kill(-child.pid, 'SIGTERM')
      const timer = setTimeout(() => process.kill(-child.pid!, 'SIGKILL'), 5000)
      await closed
      clearTimeout(timer)
    }
  }
}

try {
  const entries = execFileSync('unzip', ['-Z1', archive], { encoding: 'utf8' })
  assert.doesNotMatch(entries, /\.(ts|tsx|map|sqlite|env)$|\/(node_modules|private-plugins|\.git)\//m)
  execFileSync('unzip', ['-q', archive, '-d', join(root, 'test folder')])
  mkdirSync(bin)
  mkdirSync(join(root, 'sample project'))
  symlinkSync(process.execPath, join(bin, 'node'))
  symlinkSync(
    process.env.npm_execpath ?? execFileSync('which', ['npm'], { encoding: 'utf8' }).trim(),
    join(bin, 'npm'),
  )
  writeFileSync(join(bin, 'codex'), '#!/bin/sh\n[ "$1" = --version ] && echo codex-cli 0.190.0\n', {
    mode: 0o755,
  })
  const first = await launch(false)
  assert(!existsSync(join(app, 'node_modules/typescript')))
  const installed = statSync(stamp).mtimeMs
  assert(first === (await launch(true)))
  assert.equal(statSync(stamp).mtimeMs, installed)
  const { openPiGuard } = await import(pathToFileURL(join(app, 'server/runtime/pi/bridge.js')).href)
  const guard = openPiGuard()
  try {
    assert(existsSync(guard.env.EGRI_PI_EXTENSION))
    assert(statSync(guard.env.PI_ACP_PI_COMMAND).mode & 0o111)
  } finally {
    guard.close()
  }
  const { openScheduleMcp } = await import(pathToFileURL(join(app, 'server/runtime/schedule-mcp.js')).href)
  const bridge = await openScheduleMcp({ call: () => ({ text: 'ok' }) })
  try {
    assert(existsSync(bridge.config.args[0]))
  } finally {
    await bridge.close()
  }
  console.log(
    'Portable ZIP verified: clean install, browser sign-in, restart, project paths and agent helpers.',
  )
} finally {
  rmSync(root, { recursive: true, force: true })
}
