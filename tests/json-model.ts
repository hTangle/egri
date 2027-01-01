import { once } from 'node:events'
import { createServer } from 'node:http'
import { text } from 'node:stream/consumers'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'

type Request = { messages: unknown[]; tools?: { function: { name: string } }[]; stream: boolean }

// Some compatible servers return a single JSON message even when streaming was requested.
export async function jsonModel(t: TestContext, reply: (body: Request) => Promise<Response>) {
  const server = createServer(async (req, res) => {
    const body = JSON.parse(await text(req))
    assert.equal(body.stream, true)
    const response = await reply(body)
    res.writeHead(response.status, { 'content-type': 'application/json' })
    res.end(await response.text())
  })
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return { url: 'http://127.0.0.1:' + address.port, name: 'test', token: 'test' }
}
