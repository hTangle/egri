import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { test, type TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { chatCompletion } from '../server/chat-completion.ts'

const minute = 60000
async function fixture(t: TestContext, teamIdleMinutes = 30, background = true) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const server = createServer()
  const cancel = new AbortController()
  t.after(() => {
    cancel.abort()
    server.closeAllConnections()
    server.close()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const request = once(server, 'request')
  const response = chatCompletion(
    { url: 'http://127.0.0.1:' + address.port, token: 'fixture', name: 'local' },
    undefined,
    'test',
    [{ role: 'user', content: 'test' }],
    cancel.signal,
    undefined,
    undefined,
    background,
    { teamIdleMinutes },
  )
  const [req, res] = await request
  req.resume()
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.flushHeaders()
  return { res: res as ServerResponse, response, cancel }
}
const frame = (delta: object) => 'data: ' + JSON.stringify({ choices: [{ delta }] }) + '\r\n\r\n'

for (const background of [true, false])
  test('兼容模型按正文与思考续时，完整结束才返回答复，保留用量 background=' + background, async (t) => {
    const { res, response } = await fixture(t, 30, background)
    for (const delta of [{ reasoning_content: 'PRIVATE' }, { content: '回' }, { content: '答' }]) {
      t.mock.timers.tick(29 * minute)
      const text = frame(delta)
      res.write(text.slice(0, 12))
      res.write(text.slice(12))
      await wait(20)
    }
    t.mock.timers.tick(29 * minute)
    res.write(
      'data: {"choices":[],"usage":{"prompt_tokens":16,"completion_tokens":3,"prompt_tokens_details":{"cached_tokens":8}}}\n\ndata: [DONE]\n\n',
    )
    assert.deepEqual(await response, { answer: '回答', usage: { input: 16, output: 3, cacheRead: 8 } })
  })
test('兼容模型心跳、空白与计量不会续时，丢弃半截正文', { timeout: 5000 }, async (t) => {
  const { res, response } = await fixture(t)
  res.write(frame({ content: 'PRIVATE' }))
  await wait(20)
  t.mock.timers.tick(29 * minute)
  res.write(
    ': heartbeat\n\n' +
      frame({ content: '  ' }) +
      'data: {"choices":[],"usage":{"completion_tokens":15}}\n\n',
  )
  await wait(20)
  t.mock.timers.tick(minute)
  const result = await response
  assert.equal(result.failure, 'assistantIdle')
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/)
})
test('模型流提前关闭不提交半截结果', async (t) => {
  const { res, response } = await fixture(t)
  res.end(frame({ content: 'PRIVATE' }))
  await assert.rejects(response, /完整答复/)
})
test('用户取消优先于闲置超时，立即关闭兼容模型连接', async (t) => {
  const { res, response, cancel } = await fixture(t)
  res.write(frame({ content: 'PRIVATE' }))
  await wait(20)
  cancel.abort()
  await assert.rejects(response)
})
test('团队流式答复按独立的无进展时限停止', { timeout: 5000 }, async (t) => {
  const { response } = await fixture(t, 43)
  t.mock.timers.tick(43 * minute)
  const result = await response
  assert.equal(result.failure, 'configuredIdle')
  assert.doesNotMatch(result.error!, /30 分钟/)
})
