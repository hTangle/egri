import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { Store, secret } from '../server/store.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { agentEnv } from '../server/runtime/execute.ts'
import { tokenReport } from '../server/usage/report.ts'
import { listPlugins } from '../server/runtime/plugins.ts'

function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-acp-')))
  const directory = join(dir, 'workspace')
  const pluginDir = join(dir, 'agents')
  mkdirSync(directory)
  mkdirSync(pluginDir, { mode: 0o700 })
  const store = new Store(':memory:', secret())
  const runtime = new Runtime(store, { files: {}, roots: [directory], pluginDir, snapshots: false })
  t.after(async () => {
    await runtime.shutdown()
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const agent = 'acp:sample' as const
  const config = join(pluginDir, 'sample.json')
  // Test the ownership of a fixture we control, independent of the runner's shared Node installation.
  const command = join(dir, 'sample-agent')
  writeFileSync(command, '#!/bin/sh\nexec "$@"\n', { mode: 0o700 })
  const register = (mode = 'normal') =>
    writeFileSync(
      config,
      JSON.stringify({
        name: 'Sample',
        protocol: 'acp',
        command,
        args: [process.execPath, resolve('tests/acp-fixture.ts'), mode],
        models: ['demo-v1'],
      }),
      { mode: 0o600 },
    )
  const source = { id: 'local', agent, directory }
  const spec = () => ({
    ...source,
    op: 'spawn',
    pluginRevision: listPlugins(pluginDir).plugins[agent]?.revision,
    model: 'demo-v1',
  })
  const launch = () => (runtime.request(spec()) as { id: string }).id
  return { runtime, store, agent, source, register, pluginDir, config, spec, launch, command }
}

test('本机插件按需发现，忽略无效、可被他人改写及软链接配置，网页不接收命令行', (t) => {
  const { runtime, register, agent, pluginDir, config, spec, source, command } = fixture(t)
  const list = () => runtime.request({ op: 'agents', id: 'local' })
  assert.deepEqual(listPlugins(pluginDir).plugins, {})
  register()
  symlinkSync(config, join(pluginDir, 'alias.json'))
  writeFileSync(join(pluginDir, 'broken.json'), '{')
  const { plugins, issues } = listPlugins(pluginDir)
  assert.deepEqual(Object.keys(plugins), [agent])
  assert.equal(issues.length, 2)
  assert.ok(!JSON.stringify(list()).includes(process.execPath))
  assert.ok(!JSON.stringify(list()).includes(command))
  chmodSync(command, 0o770)
  assert.deepEqual(listPlugins(pluginDir).plugins, {})
  chmodSync(command, 0o700)
  assert.deepEqual(runtime.request({ ...source, op: 'machineModels' }), {
    models: [{ id: 'demo-v1', efforts: [] }],
  })
  assert.throws(() => runtime.request({ ...spec(), command: process.execPath }))
  assert.throws(() => runtime.request({ ...spec(), agent: 'acp:../sample' }))
  assert.throws(() => runtime.request({ ...spec(), permission: 'full-access', confirmFullAccess: true }))
  assert.deepEqual(agentEnv({ HOME: 'home', OPENAI_API_KEY: 'marker', EGRI_SECRET: 'marker' }, true), {
    HOME: 'home',
  })
  chmodSync(config, 0o666)
  assert.deepEqual(listPlugins(pluginDir).plugins, {})
})

test('启动参数换绑、删除或停用后禁止续接，旧记录保留；隔离办公平台、定时任务和跨机授权', (t) => {
  const { runtime, register, launch, spec, agent, source, config } = fixture(t)
  register()
  const before = spec()
  const id = launch()
  const send = { op: 'send', id, text: 'check' }
  const index = runtime.request({ op: 'index' }, () => {}, 'feishu') as ReturnType<Runtime['index']>
  assert.deepEqual(index.sessions, [])
  assert.throws(() => runtime.request(send, () => {}, 'feishu'), /网页/)
  assert.throws(() => runtime.request({ op: 'syncNative', id }), /网页/)
  assert.throws(
    () => runtime.request({ op: 'syncTopic', id, platform: 'feishu', revision: '1', sender: 'test' }),
    /网页/,
  )
  assert.throws(() => runtime.request({ op: 'nativeHistory', ...source }))
  assert.throws(() =>
    runtime.request({
      op: 'change',
      id,
      field: 'permission',
      value: 'full-access',
      confirmFullAccess: true,
    }),
  )
  assert.equal(runtime.deviceState(id, 'any').eligible, false)
  assert.throws(
    () =>
      runtime.request({
        op: 'schedule',
        action: 'create',
        session: id,
        text: 'test',
        binding: '',
        timing: { cadence: 'daily', time: '10:00', zone: 'Asia/Shanghai' },
      }),
    /本人飞书私聊/,
  )
  assert.deepEqual(
    runtime.request({ op: 'agents', id: 'local' }, () => {}, 'feishu'),
    { agents: [] },
  )
  register('replacement')
  assert.throws(() => runtime.request(before), /变化/)
  assert.throws(() => runtime.request(send), /变更/)
  writeFileSync(
    config,
    JSON.stringify({ name: 'Sample', command: process.execPath, protocol: 'acp', enabled: false }),
  )
  assert.throws(() => runtime.request(send), /不可用/)
  rmSync(config)
  assert.throws(() => runtime.request(send), /不可用/)
  assert.equal(runtime.detail(id).session.agent, agent)
  assert.equal(runtime.detail(id).messages.length, 0)
})

async function wait(check: () => boolean) {
  for (let n = 0; n < 250; n++) {
    if (check()) return
    await pause(20)
  }
  assert.fail('ACP event timeout')
}

test('ACP 子进程流式输出、审批、原生续接、拒绝和中断，不能重复审批', async (t) => {
  const { runtime, register, launch } = fixture(t)
  register()
  const id = launch()
  const detail = () => runtime.detail(id)
  for (const allow of [true, false, undefined]) {
    runtime.request({ op: 'send', id, text: 'check' })
    await wait(() => detail().approvals.length === 1 || !detail().session.thinking)
    const request = detail().approvals[0]?.id
    assert.ok(request)
    assert.equal(runtime.canAnswerFromFeishu(id), false)
    assert.throws(
      () => runtime.decideFromFeishu(id, request, true, { source: 'feishu-card', message: 'test' }),
      /审批已失效/,
    )
    assert.equal(detail().approvals[0]?.id, request)
    assert.equal(detail().session.nativeId, 'egri-acp-normal')
    assert.ok(detail().messages.some((m) => m.role === 'agent' && m.text === (allow ? '已连接' : '已续接')))
    if (allow === undefined) runtime.request({ op: 'action', id, action: 'abort' })
    else runtime.request({ op: 'decide', id, allow, request })
    await wait(() => !detail().session.thinking)
    if (allow !== undefined)
      assert.ok(
        detail().messages.some((m) => m.role === 'agent' && m.text.includes(allow ? '允许一次' : '已拒绝')),
      )
    assert.throws(() => runtime.request({ op: 'decide', id, allow: true, request }))
  }
})

test('插件协议不兼容、未确认模型或不支持原生恢复时停止，不自动另开会话', async (t) => {
  const { runtime, register, launch } = fixture(t)
  for (const [mode, expected] of [
    ['wrong-version', /ACP v1/],
    ['wrapped-pi', /profile/],
    ['wrong-model', /未确认所选模型/],
    ['no-load', /恢复会话/],
  ] as const) {
    register(mode)
    const id = launch()
    const detail = () => runtime.detail(id)
    if (mode === 'no-load') {
      runtime.request({ op: 'send', id, text: 'first' })
      await wait(() => detail().approvals.length > 0)
      runtime.request({ op: 'decide', id, request: detail().approvals[0].id, allow: false })
      await wait(() => !detail().session.thinking)
    }
    runtime.request({ op: 'send', id, text: 'check' })
    await wait(() => !detail().session.thinking)
    assert.match(detail().messages.at(-1)!.text, expected)
  }
})

test('Pi 根据真实入口或显式 profile 启用，未加载审批钩子时不发 prompt', async (t) => {
  const { runtime, register, agent, pluginDir, config, launch, source } = fixture(t)
  register()
  const initial = JSON.parse(readFileSync(config, 'utf8'))
  const pkg = join(source.directory, 'pi-acp')
  mkdirSync(join(pkg, 'dist'), { recursive: true })
  writeFileSync(
    join(pkg, 'package.json'),
    JSON.stringify({ name: 'pi-acp', bin: { 'pi-acp': 'dist/index.js' } }),
  )
  const file = join(pkg, 'dist', 'index.js')
  writeFileSync(file, '', { mode: 0o700 })
  const link = join(source.directory, 'pi')
  symlinkSync(file, link)
  writeFileSync(config, JSON.stringify({ ...initial, command: link }))
  assert.equal(listPlugins(pluginDir).plugins[agent]?.profile, 'pi')
  register()
  const generic = launch()
  writeFileSync(config, JSON.stringify({ ...initial, profile: 'pi' }))
  assert.throws(() => runtime.request({ op: 'send', id: generic, text: 'check' }), /变更/)
  const id = launch()
  runtime.request({ op: 'send', id, text: 'check' })
  await wait(() => !runtime.detail(id).session.thinking)
  const d = runtime.detail(id)
  assert.equal(d.approvals.length, 0)
  assert.equal(
    d.messages.some((m) => m.role === 'agent'),
    false,
  )
  assert.match(d.messages.at(-1)!.text, /未确认 Pi 审批扩展/)
  assert.equal(d.session.plugin?.capabilities?.guarded, false)
})

test('通用 ACP 记录实际声明和请求过的审批，计量按当前轮累加并可按插件分组', async (t) => {
  const { register, launch, runtime, store } = fixture(t)
  register()
  const id = launch()
  for (let i = 1; i <= 2; i++) {
    runtime.request({ op: 'send', id, text: 'check' })
    await wait(() => runtime.detail(id).approvals.length === 1)
    const d = runtime.detail(id)
    assert.deepEqual(d.session.plugin?.capabilities, {
      version: '1.0.3',
      loadSession: true,
      image: false,
      guarded: false,
      model: true,
      approval: true,
      ...(i === 2 ? { metered: true } : {}),
    })
    runtime.request({ op: 'decide', id, request: d.approvals[0].id, allow: true })
    await wait(() => !runtime.detail(id).session.thinking)
    assert.deepEqual(runtime.detail(id).usage?.cumulative, { input: 38 * i, output: 4 * i, turns: i })
  }
  const cap = runtime.request({ op: 'capabilities', id }) as { rows: Record<string, string> }
  assert.match(cap.rows.权限, /插件请求时审批/)
  assert.match(cap.rows.Token, /已收到/)
  const report = tokenReport(store.db, { scope: 'dev', range: 'all' })
  assert.equal(report.groups.agent[0].name, 'sample · ACP')
  assert.equal(report.total.cached, 16)
  assert.equal(report.total.measured, 2)
})
