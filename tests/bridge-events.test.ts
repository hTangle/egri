import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { appFor } from '../server/app.ts'
import { Hub } from '../server/hub.ts'
import { configureBridge } from '../server/bridge.ts'
import { notifications } from '../server/bridge-events.ts'
import { transcript, usage, visible } from '../server/bridge-messages.ts'
import { Store, secret } from '../server/store.ts'

function row(seq: number, data: object) {
  return {
    seq,
    id: 'm' + seq,
    createdAt: seq,
    content: { role: 'agent', content: { type: 'codex', data } },
  }
}
test('同一流只展示最新正文，结尾快照保留，私聊不转发中间态', () => {
  const data = { id: 'one', type: 'message', streamSnapshot: true }
  const a = row(1, { ...data, live: true, message: '答' })
  const b = row(2, { ...data, live: true, message: '答案' })
  const c = row(3, { ...data, message: '答案。' })
  assert.equal(visible(a), undefined)
  assert.equal(visible(c)?.text, '答案。')
  assert.deepEqual(transcript([a, b]), [
    { id: 'stream:one', seq: 2, time: 2, role: 'agent', text: '答案', live: true },
  ])
  assert.deepEqual(transcript([a, b, c, b]), [
    { id: 'stream:one', seq: 3, time: 3, role: 'agent', text: '答案。' },
  ])
  assert.equal(transcript([row(4, { ...data, type: 'reasoning', message: 'hidden' })]).length, 0)
  assert.equal(visible(row(5, { type: 'message', scope_role: 'child', message: 'hidden' })), undefined)
  assert.equal(
    visible({
      id: 'x',
      seq: 6,
      createdAt: 6,
      content: {
        role: 'agent',
        content: {
          type: 'output',
          data: { isSidechain: true, type: 'assistant', message: { content: 'hidden' } },
        },
      },
    }),
    undefined,
  )
  assert.equal(
    usage([
      row(7, {
        type: 'token_count',
        info: { contextTokens: 35, total: { inputTokens: 12, outputTokens: 6 } },
      }),
    ])?.context,
    35,
  )
})

test('事件按会话过滤，支持跨字节分片，撤权后不再通知', async () => {
  const line = (sessionId: string) =>
    'data: ' + JSON.stringify({ type: 'message-received', sessionId, message: '内容' }) + '\r\n\r\n'
  const bytes = Buffer.from(line('other') + line('abc') + line('abc'))
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (const byte of bytes) c.enqueue(Uint8Array.of(byte))
      c.close()
    },
  })
  let checks = 0
  const output: string[] = []
  for await (const frame of notifications(stream, 'abc', () => ++checks <= 1)) output.push(frame)
  assert.deepEqual(output, [': connected\n\n', 'data: refresh\n\n'])
})

test('真实 HTTP 事件订阅需要独立登录，向浏览器只发送刷新信号', async (t) => {
  const store = new Store(':memory:', secret())
  const hub = new Hub(store)
  const app = appFor(hub)
  const key = secret()
  let calls = 0
  const server = createServer((req, res) => {
    if (req.url === '/api/auth') return res.end(JSON.stringify({ token: key }))
    calls++
    assert.equal(req.headers.authorization, 'Bearer ' + key)
    assert.equal(req.url, '/api/events?sessionId=s1')
    res.setHeader('Content-Type', 'text/event-stream')
    res.end(
      'data: ' +
        JSON.stringify({ type: 'message-received', sessionId: 's1', message: { text: key } }) +
        '\n\n',
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.close()
    await app.close()
    store.db.close()
  })
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  configureBridge(hub, { EGRI_BRIDGE_URL: url, EGRI_BRIDGE_TOKEN: secret() })
  const get = (egri: string) => app.inject({ url: '/api/bridge/events?id=s1', cookies: { egri } })
  assert.equal((await get('')).statusCode, 403)
  const member = store.accounts.put({ ...store.accounts.get('admin')!, role: 'member', id: 'u' })
  hub.bridge.set(member.id, hub.bridge.get('admin')!)
  assert.equal((await get(store.ticket('u'))).statusCode, 403)
  const ticket = store.ticket('admin')
  const r = await get(ticket)
  assert.equal(r.statusCode, 200)
  assert.match(String(r.headers['content-type']), /text\/event-stream/)
  assert.equal(r.body, ': connected\n\ndata: refresh\n\n')
  store.logout(ticket)
  assert.equal((await get(ticket)).statusCode, 403)
  assert.equal(calls, 1)
})

test('SSE 直传按流合并的正文与工具名，丢弃推理、侧链、工具参数及原始字段', async () => {
  const entries = [
    row(1, { type: 'message', id: 'a', message: '增量', live: true, streamSnapshot: true, raw: 'hidden' }),
    row(2, { type: 'message', id: 'a', message: '增量正文', streamSnapshot: true }),
    row(3, { type: 'tool-call', name: 'Read', input: { file: 'hidden' } }),
    row(4, { type: 'reasoning', message: 'hidden' }),
    row(5, { type: 'message', message: 'hidden', isSidechain: true }),
    row(6, { type: 'tool-call-result', output: 'hidden' }),
  ]
  const data =
    entries
      .map(
        (message) =>
          'data: ' + JSON.stringify({ type: 'message-received', sessionId: 's', message }) + '\n\n',
      )
      .join('') + 'data: {"type":"messages-invalidated","sessionId":"s"}\n\n'
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const byte of Buffer.from(data)) c.enqueue(Uint8Array.of(byte))
      c.close()
    },
  })
  const frames: string[] = []
  for await (const frame of notifications(body, 's', () => true)) frames.push(frame)
  assert.doesNotMatch(frames.join(''), /hidden|tool-call-result|reasoning/)
  const messages = frames.filter((f) => f.startsWith('data: {')).map((f) => JSON.parse(f.slice(6)).message)
  assert.deepEqual(
    messages.map((m) => [m.id, m.text, !!m.live]),
    [
      ['stream:a', '增量', true],
      ['stream:a', '增量正文', false],
      ['m3', 'Read', false],
    ],
  )
  assert.equal(frames.at(-1), 'data: reset\n\n')
})
