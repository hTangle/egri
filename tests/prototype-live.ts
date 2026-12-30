// One opt-in generation in a disposable CLI home. No platform connection.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deviceModel } from './device-model.ts'
import { appFor } from '../server/app.ts'
import { Hub } from '../server/hub.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { Store, secret } from '../server/store.ts'
import { inspectFiles } from '../server/runtime/repository.ts'

assert.equal(process.env.EGRI_R15_LIVE, 'deepseek-1214')
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-proto-live-')))
let gateway: Awaited<ReturnType<typeof deviceModel>> | undefined
try {
  gateway = await deviceModel(dir, 'claude', 3)
  const { stdout } = await promisify(execFile)(
    gateway.cli,
    [
      '-p',
      '用完整 HTML 生成一个只有一个可点击按钮、点击后按钮文本变为 OK 的极简原型。使用内联 onclick，不依赖外部资源。只返回 HTML 源码。',
      '--strict-mcp-config',
      '--tools',
      '',
      '--no-session-persistence',
      '--model',
      'auto/deepseek-v4.1-flash-1214[1m]',
    ],
    { cwd: dir, timeout: 80000 },
  )
  gateway.assertUsed()
  const path = 'Demo 原型.html'
  const html = stdout.match(/(?:<!doctype html>\s*)?<html\b[\s\S]*?<\/html>/i)?.[0]
  assert.ok(html && /<button\b/i.test(html) && /onclick|addEventListener/i.test(html))
  writeFileSync(join(dir, path), html)
  const result = await inspectFiles(dir, { kind: 'file', path, version: '' })
  assert.ok(result.version && result.text === html)
  const store = new Store(':memory:', secret())
  const runtime = new Runtime(store, { roots: [dir], files: { claude: gateway.cli } })
  const app = appFor(new Hub(store), { runtime })
  try {
    const { id } = runtime.request({ op: 'spawn', agent: 'claude', id: 'local', directory: dir }) as {
      id: string
    }
    const owner = store.ticket('admin')
    const manage = (payload: object) =>
      app.inject({
        method: 'POST',
        url: '/api/runtime/preview-shares',
        cookies: { egri_native: owner },
        payload: { id, path, ...payload },
      })
    const issued = await manage({ op: 'create', ttl: 3600, version: result.version })
    assert.equal(issued.statusCode, 200)
    const { created } = issued.json()
    const read = () =>
      app.inject({ method: 'POST', url: '/api/preview-share', payload: { token: created.token } })
    assert.ok((await read()).json().html === html)
    assert.equal((await manage({ op: 'revoke', share: created.id })).statusCode, 200)
    assert.equal((await read()).statusCode, 404)
    console.log(
      'verified standalone interactive HTML, private snapshot and revocation from Claude Code / DeepSeek 1214',
      html.length,
    )
  } finally {
    await app.close()
    store.db.close()
  }
} finally {
  try {
    await gateway?.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
