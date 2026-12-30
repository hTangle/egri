import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import sharp from 'sharp'
import { Store, secret } from '../server/store.ts'
import { appendCodexChunk } from '../server/runtime/codex-echo.ts'
import { openCodeImages } from '../server/runtime/opencode-images.ts'
import { topicFixture } from './topic-fixture.ts'

test('图片上限默认 20，仅所有者可在本机调整，设置生效后旧页面和超量消息不可绕过', async (t) => {
  const f = await topicFixture()
  t.after(() => f.close())
  const url = '/api/image-settings'
  const ticket = f.store.ticket('admin')
  const save = (limit: number, previous = 20, cookie = ticket) =>
    f.app.inject({ url, method: 'POST', cookies: { egri_native: cookie }, payload: { limit, previous } })
  assert.equal(f.hub.view(f.admin).pictureLimit, 20)
  assert.equal((await save(1, 20, 'bad')).statusCode, 401)
  for (const role of ['member', 'admin'] as const) {
    const { id } = f.hub.saveMember(f.admin, { id: '', enabled: true, role, name: role, ids: {} })
    assert.equal((await save(1, 20, f.store.ticket(id))).statusCode, 403)
  }
  for (const n of [0, 1.5, 101]) assert.equal((await save(n)).statusCode, 400)
  const id = f.create()
  const picture = { mime: 'image/png' as const, bytes: Buffer.from('fixture') }
  const ids = Array.from({ length: 21 }, () => f.store.images.put(id, picture))
  const send = (n: number) => f.request({ op: 'send', text: '请分析图片', id, imageIds: ids.slice(0, n) })
  const refused = await send(21)
  assert.equal(refused.statusCode, 400)
  assert.match(refused.json().error, /20 张/)
  assert.equal((await save(21)).statusCode, 200)
  assert.equal(f.hub.view(f.admin).pictureLimit, 21)
  assert.equal((await save(10)).statusCode, 409)
  assert.equal((await send(21)).statusCode, 200)
  assert.equal((await save(1, 21)).statusCode, 200)
  assert.equal((await send(2)).statusCode, 400)
  assert.equal(f.runtime.detail(id).messages[0].imageIds?.length, 21)
  assert.equal(f.store.images.load(id, ids)?.length, 21)
})

test('图片上限保存在当前工作台，数据库重开仍有效', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'egri-picture-settings-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const file = join(directory, 'test.db'),
    token = secret()
  const store = new Store(file, token)
  store.images.setLimit(100, 20)
  store.db.close()
  const reopened = new Store(file, token)
  t.after(() => reopened.db.close())
  assert.equal(reopened.images.limit, 100)
})

test('Codex 大图回显可跨任意分块，保留消息文字、工具审批及原有事件大小保护', () => {
  const data = '/+/A'.repeat(120000) + 'AA=='
  const image = { type: 'image', url: 'data:image/png;base64,' + data }
  const content = [
    { type: 'text', text: '原文 ' + JSON.stringify({ type: 'image', url: 'data:image/png;base64,test' }) },
    ...Array(20).fill(image),
  ]
  const item = { type: 'userMessage', id: 'm', content }
  const frames = [
    { method: 'item/started', params: { item } },
    { method: 'item/completed', params: { item } },
    { id: 2, result: { thread: { turns: [{ items: [item] }] } } },
  ]
  for (const frame of frames) {
    const line = JSON.stringify(frame)
    assert.ok(line.length > 8 * 1024 * 1024)
    let buffer = ''
    for (let i = 0; i < line.length; i += 32003) {
      buffer = appendCodexChunk(buffer, line.slice(i, i + 32003))
      assert.ok(buffer.length < 4000)
    }
    assert.deepEqual(JSON.parse(buffer), JSON.parse(line.replaceAll(data, '')))
  }
  const tiny = JSON.stringify({
    method: 'item/started',
    params: {
      item: { type: 'userMessage', content: [{ type: 'image', url: 'data:image/jpeg;base64,aB+/cD==' }] },
    },
  })
  assert.equal([...tiny].reduce(appendCodexChunk, ''), tiny.replace('aB+/cD==', ''))
  for (const frame of [
    { id: 2, method: 'item/commandExecution/requestApproval', params: { image } },
    { method: 'item/completed', params: { item: { type: 'mcpToolCall', image } } },
  ]) {
    const line = JSON.stringify(frame)
    assert.equal(appendCodexChunk('', line), line)
  }
})

test('OpenCode 大图只压缩传给模型的副本，不改小图、不丢图、不乱序', async () => {
  const bytes = await sharp(randomBytes(480 * 480 * 3), { raw: { width: 480, height: 480, channels: 3 } })
    .png()
    .toBuffer()
  const large = { mime: 'image/png' as const, data: bytes.toString('base64') }
  const small = {
    mime: 'image/png' as const,
    data: (await sharp(bytes).resize(64).png().toBuffer()).toString('base64'),
  }
  const signal = new AbortController().signal
  const normal = [small, large]
  assert.equal(await openCodeImages(normal, signal), normal)
  const batch = [...Array(12).fill(large), small, ...Array(7).fill(large)]
  const result = await openCodeImages(batch, signal)
  assert.equal(result.length, 20)
  assert.equal(result[12], small)
  assert.ok(result.reduce((n, x) => n + x.data.length, 0) <= 9 * 1024 * 1024)
  assert.equal((await sharp(Buffer.from(result[0].data, 'base64')).metadata()).format, 'jpeg')
  assert.deepEqual(Buffer.from(batch[0].data, 'base64'), bytes)
  await assert.rejects(openCodeImages(batch, AbortSignal.abort()))
})
