// Build first. Default to the offline fixture. The live variant uses a
// disposable OpenCode installation profile behind the guarded DeepSeek gateway.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium, type Browser } from 'playwright-core'
import { Store, secret } from '../server/store.ts'
import { Hub } from '../server/hub.ts'
import { appFor } from '../server/app.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { privateOpenCodeConfig } from '../server/runtime/private-opencode.ts'
import { deviceModelId } from '../server/model-id.ts'
import { deviceModel } from './device-model.ts'

const live = process.env.EGRI_R15_LIVE === 'deepseek-1214'
const base = realpathSync(mkdtempSync(join(tmpdir(), 'egri-acp-browser-')))
const pluginDir = join(base, 'agents')
const directory = join(base, 'project')
mkdirSync(directory)
const token = secret()
const store = new Store(':memory:', token)
const runtime = new Runtime(store, { roots: [directory], files: {}, pluginDir, snapshots: false })
const app = appFor(new Hub(store), { secure: false, runtime })
let browser: Browser | undefined
let gateway: Awaited<ReturnType<typeof deviceModel>> | undefined
try {
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  browser = await chromium.launch({ channel: 'chrome' })
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1380, height: 910 } })
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.name))
  page.setDefaultTimeout(8000)
  await page.goto(url)
  await page.getByLabel('个人访问密钥').fill(token)
  const btn = (name: string) => page.getByRole('button', { name, exact: true })
  await btn('登录').click()
  await page.locator('.mast').waitFor()
  const dialog = page.getByRole('dialog')
  const launch = async () => {
    await btn('新建会话').first().click()
    await dialog.waitFor()
  }
  await launch()
  await dialog.getByText(/未发现受支持/).waitFor()
  await dialog.getByText('接入本机 ACP 插件').click()
  assert.ok((await dialog.locator('.acp-help code').innerText()).includes(pluginDir))
  await btn('复制配置').waitFor()
  const model = live ? 'gateway/' + deviceModelId : 'demo-v1'
  let command = process.execPath,
    args = [resolve('tests/acp-fixture.ts'), 'normal']
  if (live) {
    gateway = await deviceModel(base, 'opencode')
    const config = privateOpenCodeConfig([], model, false, true)
    assert.ok(!config.includes("'") && !base.includes("'"))
    command = join(base, 'test-runner')
    writeFileSync(
      command,
      [
        '#!/bin/bash',
        'set -eu',
        "export OPENCODE_CONFIG_CONTENT='" + config + "'",
        "exec '" + gateway.cli + '\' "$@"',
        '',
      ].join('\n'),
      { mode: 0o700 },
    )
    args = ['acp']
  }
  mkdirSync(pluginDir, { mode: 0o700 })
  const config = join(pluginDir, 'sample.json')
  writeFileSync(
    config,
    JSON.stringify({ protocol: 'acp', command, args, name: 'Sample CLI', models: [model] }),
    { mode: 0o600 },
  )
  await btn('重新扫描').click()
  await btn('Sample CLI · ACP').click()
  await dialog.getByRole('combobox', { name: '模型', exact: true }).click()
  await dialog.getByText(model, { exact: true }).first().click()
  await btn('启动会话').click()
  const input = page.getByPlaceholder('给 Sample CLI 发送消息…')
  await input.waitFor()
  assert.equal(await btn('同步会话').count(), 0)
  const id = page.url().split('#remote/')[1]
  const detail = () => runtime.detail(id)
  assert.equal(detail().session.model, model)
  assert.equal(detail().session.agent, 'acp:sample')
  console.log('启动后新增配置、工作台选择插件及模型、隐藏未支持能力通过')
  const send = async (text: string) => {
    await input.fill(text)
    await input.press('Enter')
  }
  const waitFor = async (fn: () => boolean) => {
    const deadline = Date.now() + (live ? 60000 : 8000)
    do {
      const m = detail().messages.at(-1)
      if (m?.role === 'error') throw Error('plugin error ' + m.text.slice(0, 90))
      if (fn()) return
      await page.waitForTimeout(120)
    } while (Date.now() < deadline)
    throw Error('timed out waiting for plugin')
  }
  await send(
    live
      ? '本次隔离联测代号是样例6100。请仅用 shell 执行一次 pwd，成功后只回复 ACP-OK，未获准请立即停止。不要执行其他操作。'
      : 'first',
  )
  await waitFor(() => detail().approvals.length === 1)
  const req = detail().approvals[0]
  if (live) assert.equal(JSON.parse(req.args).command, 'pwd')
  await btn('允许一次').click()
  const done = (text: string) =>
    !detail().session.thinking && detail().messages.some((m) => m.role === 'agent' && m.text.includes(text))
  await waitFor(() => done(live ? 'ACP-OK' : '允许一次'))
  const native = detail().session.nativeId
  assert.ok(native)
  await page.reload()
  await input.waitFor()
  await send(live ? '刚才的隔离联测代号是什么？不要用工具，只输出代号。' : 'second')
  if (!live) await btn('拒绝').click()
  const result = live ? '样例6100' : '已拒绝'
  await waitFor(() => done(result))
  await page.locator('.md').filter({ hasText: result }).last().waitFor()
  assert.equal(detail().session.nativeId, native)
  gateway?.assertUsed()
  if (!live) {
    await page.getByTitle('查看 Token 用量与上下文').click()
    await page.locator('.usage-panel').getByText('84 tokens', { exact: true }).waitFor()
    await btn('关闭用量详情').click()
    await page.getByTitle('更多操作', { exact: true }).click()
    await page.locator('.toolbar .popover').getByRole('button', { name: '开发工具' }).click()
    await btn('Agent 能力').click()
    await dialog.getByText(/已收到本会话用量/).waitFor()
    await dialog.getByText(/无法保证拦截写操作/).waitFor()
    await dialog.getByTitle('关闭', { exact: true }).click()
    console.log('能力页说明审批边界、Token 详情累计两轮通过')
  }
  rmSync(config)
  await launch()
  await dialog.getByText(/未发现受支持/).waitFor()
  assert.equal(await btn('Sample CLI · ACP').count(), 0)
  assert.deepEqual(errors, [])
  console.log('浏览器审批、刷新续接、结果回显及删除配置后停止提供插件通过')
} finally {
  await browser?.close()
  await runtime.shutdown()
  await app.close()
  store.db.close()
  try {
    await gateway?.close()
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
}
