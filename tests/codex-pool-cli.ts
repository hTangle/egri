// Real app-server, loopback-only test Responses endpoint. No cloud model or account required.
import { createServer } from 'node:http'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
const home = realpathSync(mkdtempSync(join(tmpdir(), 'egri-codex-fixture-')))
let requests = 0,
  marker = ''
const server = createServer(async (req, res) => {
  if (req.url !== '/v1/responses' || req.method !== 'POST' || req.headers.authorization) {
    res.writeHead(403).end()
    return
  }
  let raw = ''
  for await (const chunk of req) raw += chunk
  const incoming = raw.match(/随机代号 ([a-f0-9]{10})/)
  if (incoming) marker = incoming[1]
  const n = ++requests
  const id = 'msg_' + n
  const response = {
    id: 'resp_' + n,
    object: 'response',
    model: 'gpt-5.4',
    status: 'in_progress',
    output: [],
  }
  const item = { id, type: 'message', role: 'assistant', content: [] }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const send = (type: string, payload: object) =>
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...payload }) + '\n\n')
  send('response.created', { response })
  send('response.output_item.added', { output_index: 0, item })
  send('response.output_text.delta', { output_index: 0, content_index: 0, item_id: id, delta: marker })
  const done = {
    ...item,
    status: 'completed',
    content: [{ type: 'output_text', text: marker, annotations: [] }],
  }
  send('response.output_item.done', { output_index: 0, item: done })
  send('response.completed', {
    response: {
      ...response,
      status: 'completed',
      output: [done],
      usage: { input_tokens: 32, output_tokens: 4, total_tokens: 36 },
    },
  })
  res.end()
})
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  writeFileSync(
    join(home, 'config.toml'),
    `model = "gpt-5.4"
model_provider = "fixture"
[model_providers.fixture]
name = "fixture"
base_url = "http://127.0.0.1:${address.port}/v1"
wire_api = "responses"
requires_openai_auth = false
`,
  )
  const proc = spawn(process.execPath, ['tests/pool-live.ts', 'codex'], {
    stdio: 'inherit',
    env: { HOME: home, CODEX_HOME: home, PATH: process.env.PATH, TMPDIR: tmpdir() },
  })
  const [status] = await once(proc, 'exit')
  assert.equal(requests, 2)
  assert.equal(status, 0)
} finally {
  server.close()
  server.closeAllConnections()
  rmSync(home, { recursive: true, force: true })
}
