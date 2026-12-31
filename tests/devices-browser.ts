// Explicit opt-in only. Run after building, from a Mac with SSH access to an R14+ Linux site.
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, realpathSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { once } from 'node:events'
import { chromium, type Browser } from 'playwright-core'
import { Store, secret, Records } from '../server/store.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { freePort } from '../ops/service.ts'
import type { RemoteIndex } from '../shared.ts'

import { serveDeviceHost } from '../server/devices/host.ts'
import { deviceModel } from './device-model.ts'
import { testTask } from './device-task.ts'
const agent = process.env.EGRI_R15_AGENT ?? 'claude'
if (agent !== 'codex' && agent !== 'opencode' && agent !== 'claude') throw Error('不支持的测试执行端')
const live = process.env.EGRI_R15_LIVE === 'deepseek-1214'
let gateway: Awaited<ReturnType<typeof deviceModel>> | undefined
let rt: Runtime | undefined, stopHost: (() => Promise<void>) | undefined
const host = process.argv[2]
if (!/^[\w.][\w.-]*@[\w][\w.-]*$/.test(host || '') || process.platform !== 'darwin')
  throw Error('请指定已验证的 SSH user@host，在 Mac 上执行')
const args = [
  '-T',
  '-o',
  'ControlPath=none',
  '-o',
  'ForwardAgent=no',
  '-o',
  'BatchMode=yes',
  '-o',
  'ConnectTimeout=8',
  '-o',
  'StrictHostKeyChecking=yes',
]
const base = realpathSync(mkdtempSync(join(tmpdir(), 'egri-r15-')))
const home = join(base, 'state'),
  one = join(base, 'portal'),
  two = join(base, 'sandbox'),
  hidden = join(base, 'not-offered')
const children: ChildProcess[] = []
function launch(program: string, argv: string[]) {
  const child = spawn(program, argv, { env: { ...process.env, EGRI_NATIVE_HOME: home }, stdio: 'pipe' })
  children.push(child)
  child.stdin.on('error', () => {})
  return child
}
async function wait(test: () => boolean | Promise<boolean>, label: string) {
  for (let i = 0; i < 90; i++) {
    if (await test()) return
    await sleep(160)
  }
  throw Error('等待超时 ' + label)
}
async function stop(p: ChildProcess) {
  if (p.exitCode !== null || p.signalCode !== null) return
  const exit = once(p, 'exit')
  p.stdin?.end()
  if (p !== children[0]) p.kill('SIGTERM')
  const timer = setTimeout(() => p.kill('SIGKILL'), 4500)
  try {
    await exit
  } finally {
    clearTimeout(timer)
  }
}
let browser: Browser | undefined, local: Store | undefined
try {
  for (const path of [home, one, two, hidden]) mkdirSync(path)
  const store = (local = new Store(join(home, 'egri.sqlite'), secret()))
  const projects = new Records<{ id: string }>(store.db, 'chosen_projects')
  for (const id of [one, two, hidden]) projects.put({ id })
  if (live) gateway = await deviceModel(base, agent)
  const runtime = (rt = new Runtime(store, {
    roots: [one, two, hidden],
    snapshots: live,
    files: { claude: 'unused', [agent]: gateway?.cli ?? 'unused' },
    run: live
      ? undefined
      : async () => {
          throw Error('禁止执行')
        },
  }))
  if (live) stopHost = await serveDeviceHost(home, store, runtime)
  const create = (directory: string, title: string) => {
    const { id } = runtime.request({ op: 'spawn', id: 'local', agent: 'claude', directory }) as {
      id: string
    }
    runtime.request({ op: 'rename', id, title })
    return id
  }
  const original = create(one, 'Mac 项目会话')
  store.db
    .prepare('INSERT INTO runtime_messages(session,json) VALUES(?,?)')
    .run(
      original,
      JSON.stringify({ id: crypto.randomUUID(), time: Date.now(), role: 'agent', text: '隔离正文 R152' }),
    )
  create(two, '未授权会话')
  create(hidden, '未选择的项目')
  const paths = execFileSync(
    'git',
    [
      'ls-files',
      '-z',
      '--',
      'server',
      'shared.ts',
      'team.ts',
      'transcript.ts',
      'usage-stats.ts',
      'package.json',
    ],
    { encoding: 'utf8' },
  )
    .split('\0')
    .filter(Boolean)
  for (const file of ['bridge', 'directory', 'protocol'])
    if (!paths.includes('server/devices/' + file + '.ts')) paths.push('server/devices/' + file + '.ts')
  const archive = execFileSync(
    'tar',
    ['--no-xattrs', '-czf', '-', 'dist', 'tests/devices-site.ts', ...paths],
    { env: { ...process.env, COPYFILE_DISABLE: '1' }, maxBuffer: 12 * 1024 * 1024 },
  )
  // Only the test process owns the temporary directory. stdin EOF or timeout closes it.
  const helper = launch('/usr/bin/ssh', [
    ...args,
    host,
    [
      'set -eu',
      'umask 077',
      'dir=$(mktemp -d /tmp/egri-r15-XXXXXXXX)',
      'trap \'rm -rf -- "$dir"\' EXIT',
      'cd "$dir"',
      'head -c ' + archive.length + ' | tar -xzf -',
      'ln -s "$HOME/.local/opt/egri/current/node_modules" node_modules',
      'nodebin=$(ls -d "$HOME"/.nvm/versions/node/v24.*/bin/node | sort -V | tail -1)',
      'timeout 260 env -i HOME="$dir" PATH=/usr/bin:/bin "$nodebin" tests/devices-site.ts',
    ].join('; '),
  ])
  let startup = ''
  helper.stdout.on('data', (b) => {
    startup += String(b)
  })
  helper.stderr.on('data', (b) => {
    console.error(
      String(b)
        .split('\n')
        .filter((line) => /Error:|not found|No such|denied|timed out/.test(line))
        .join('\n'),
    )
  })
  helper.stdin.write(archive)
  await wait(() => startup.includes('\n'), '临时中心启动')
  const site = JSON.parse(startup.split('\n')[0]) as {
    owner: string
    other: string
    port: number
    web: string
  }
  const localPort = await freePort()
  const url = 'http://127.0.0.1:' + localPort
  launch('/usr/bin/ssh', [
    ...args,
    '-N',
    '-o',
    'ExitOnForwardFailure=yes',
    '-L',
    '127.0.0.1:' + localPort + ':127.0.0.1:' + site.web,
    host,
  ])
  await wait(async () => {
    try {
      return (await fetch(url, { signal: AbortSignal.timeout(1200) })).ok
    } catch {
      return false
    }
  }, '临时站点隧道')
  const api = async (path: string, data: object, who = site.owner) =>
    await fetch(url + '/api/' + path, {
      method: 'POST',
      body: JSON.stringify(data),
      headers: { cookie: 'egri_native=' + who, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(3000),
    })
  async function index() {
    const res = await api('runtime', { op: 'index' })
    assert.equal(res.status, 200)
    return ((await res.json()) as RemoteIndex).peers!
  }
  const catalog = async () => (await index()).devices[0]
  assert.equal((await api('runtime', { op: 'index' }, site.other)).status, 403)
  assert.equal((await api('devices', { op: 'reject' }, site.other)).status, 403)
  browser = await chromium.launch({ channel: 'chrome' })
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1360, height: 860 } })
  page.setDefaultTimeout(10500)
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.name))
  await page.context().addCookies([{ url, name: 'egri_native', value: site.owner }])
  await page.route('**/*', (route) =>
    route
      .request()
      .url()
      .startsWith(url + '/')
      ? route.continue()
      : route.abort(),
  )
  await page.goto(url)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const row = (title: string) => page.locator('.inbox-row').filter({ hasText: title })
  const dialog = page.getByRole('dialog')
  await row('中心项目会话').waitFor()
  const client = 'server/devices/client.ts'
  const cli = launch(process.execPath, [
    client,
    'pair',
    '--name',
    '测试 Mac',
    '--host',
    host,
    '--port',
    String(site.port),
    live ? '--execute' : '--project',
    one,
    live ? '--view' : '--project',
    two,
  ])
  let logs = ''
  cli.stdout.on('data', (b) => {
    logs += String(b)
  })
  await wait(() => /配对码 [A-F0-9]{8}/.test(logs), 'Mac 签名')
  const code = logs.match(/配对码 ([A-F0-9]{8})/)![1]
  await wait(async () => !!(await index()).requests.length, '待确认请求')
  const request = (await index()).requests[0]
  assert.ok(logs.includes(request.fingerprint))
  assert.deepEqual(request.projects.map((p) => p.name).sort(), ['portal', 'sandbox'])
  assert.ok(!JSON.stringify(request).includes(one))
  assert.equal(
    (
      await api('devices', {
        op: 'approve',
        request: request.id,
        projects: [request.projects[0].id],
        code: code === 'AAAAAAAA' ? 'BBBBBBBB' : 'AAAAAAAA',
      })
    ).status,
    403,
  )
  await button('运行设备').click()
  await dialog.getByLabel('配对码').fill(code)
  await dialog.getByRole('checkbox', { name: /portal/ }).check()
  await button('确认配对').click()
  await wait(async () => (await catalog())?.sessions.length === 1, '授权会话')
  const first = await catalog()
  assert.equal(first.sessions[0].title, 'Mac 项目会话')
  assert.ok(!JSON.stringify(first).includes(original) && !JSON.stringify(first).includes(base))
  assert.equal(statSync(join(home, 'device-client.json')).mode & 0o777, 0o600)
  assert.equal(
    (await api('devices', { op: 'revoke', id: first.id, revision: first.revision }, site.other)).status,
    403,
  )
  await dialog.getByTitle('关闭').click()
  await row('Mac 项目会话').waitFor()
  assert.equal(await row('未授权会话').count(), 0)
  assert.equal(await page.locator('.project-head').filter({ hasText: 'portal' }).count(), 2)
  await row('Mac 项目会话').click()
  if (live) await page.locator('.peer-thread').getByText('隔离正文 R152').waitFor()
  else await page.locator('main.peer-summary').getByText('只读').waitFor()
  assert.equal(await page.locator('main textarea').count(), 0)
  await page.getByLabel('按设备筛选').selectOption('peer:' + first.id)
  assert.equal(await row('中心项目会话').count(), 0)
  console.log('配对、错码拒绝、同名项目、设备筛选、账号与目录隔离通过')
  runtime.request({ op: 'rename', id: original, title: 'Mac 更新后标题' })
  await wait(async () => (await catalog()).sessions[0]?.title === 'Mac 更新后标题', '实时更新')
  // Disconnect the direct child of our own test client only.
  const interrupt = () => {
    const pids = execFileSync('pgrep', ['-P', String(cli.pid), '-x', 'ssh'], { encoding: 'utf8' })
      .trim()
      .split('\n')
    assert.equal(pids.length, 1)
    process.kill(Number(pids[0]), 'SIGTERM')
  }
  interrupt()
  await wait(async () => !(await catalog()).online, '离线')
  await wait(
    async () =>
      logs.split('已连接').length >= 3 &&
      (await catalog()).online &&
      (await catalog()).sessions.length === 1,
    '自动重连',
  )
  assert.equal((await index()).devices.length, 1)
  assert.equal((await catalog()).sessions[0].id, first.sessions[0].id)
  console.log('主动断开临时 SSH 后，同一身份自动重连，目录无重复')
  if (live) {
    await testTask(page, one, catalog, interrupt, api, site.other, agent)
    assert.ok(gateway)
    gateway.assertUsed()
    const turns = store.db
      .prepare('SELECT COUNT(*) AS turns, COUNT(DISTINCT session) AS sessions FROM device_receipts')
      .get()
    assert.ok(turns?.turns === 2 && turns.sessions === 1, '只接收一轮写入和一轮拒绝')
    const tool = store.db
      .prepare(
        "SELECT json_extract(json,'$.step.approval') AS decision FROM runtime_messages WHERE json_extract(json,'$.step.approval') IS NOT NULL ORDER BY seq",
      )
      .all()
    assert.deepEqual(
      tool.map((v) => v.decision),
      ['已允许一次', '已拒绝'],
    )
    console.log(agent, '验收库核对通过，两轮任务、同一会话、允许与拒绝各一次')
    await row('Mac 更新后标题').click()
  }
  await stop(cli)
  await wait(async () => !(await catalog()).online, '手动断开')
  await page
    .locator(live ? '.peer-thread' : '.peer-summary')
    .getByText(/设备离线/)
    .waitFor()
  const next = launch(process.execPath, [client, 'connect'])
  await wait(async () => (await catalog()).online, '持久化身份重连')
  await button('管理设备').click()
  if (process.env.EGRI_DEVICE_SHOTS) {
    await dialog.locator('fieldset').getByText('在线', { exact: true }).waitFor()
    await sleep(350)
    await page.screenshot({ path: join(process.env.EGRI_DEVICE_SHOTS, 'devices.png') })
  }
  await dialog.getByRole('checkbox', { name: /portal/ }).uncheck()
  await dialog.getByRole('checkbox', { name: /sandbox/ }).check()
  await button('保存项目权限').click()
  await wait(async () => (await catalog()).sessions[0]?.title === '未授权会话', '更新授权')
  assert.equal((await catalog()).sessions.length, 1)
  if (live) {
    const d = await catalog()
    assert.equal(
      (
        await api('devices/action', {
          target: { peer: d.id, project: d.sessions[0].project, revision: d.revision, epoch: d.epoch },
          action: { op: 'send', job: crypto.randomUUID(), agent, text: 'denied' },
        })
      ).status,
      403,
    )
  }
  await dialog.getByText('设备设置', { exact: true }).click()
  await dialog.getByLabel('设备名称').fill('验收 Mac')
  await button('保存名称').click()
  await wait(async () => (await catalog()).name === '验收 Mac', '设备改名')
  await dialog.getByText('验收 Mac', { exact: true }).waitFor()
  await wait(async () => (await catalog()).online, '改名重连')
  await page.setViewportSize({ width: 390, height: 844 })
  assert.ok(await dialog.evaluate((el) => el.clientHeight > 800))
  assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
  await dialog.getByText('设备设置', { exact: true }).click()
  page.once('dialog', (d) => d.accept())
  await button('撤销设备').click()
  await wait(async () => !(await index()).devices.length, '撤销设备')
  await wait(() => next.exitCode === 1, '旧设备被拒')
  await dialog.getByTitle('关闭').click()
  await page.getByLabel('按设备筛选').waitFor({ state: 'detached' })
  assert.deepEqual(errors, [])
  console.log('离线摘要、重启客户端、替换授权、改名、移动端、撤销及旧身份拒绝通过')
} finally {
  await browser?.close().catch(() => {})
  for (const child of children.toReversed()) await stop(child)
  await stopHost?.()
  await rt?.shutdown()
  local?.db.close()
  rmSync(base, { recursive: true, force: true })
  await gateway?.close()
}
