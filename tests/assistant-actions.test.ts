import assert from 'node:assert/strict'
import { test } from 'node:test'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { turnActions, validated } from '../server/assistant-actions.ts'
import { skillPermission } from '../server/assistant-skill-control.ts'
import { chatCompletion } from '../server/chat-completion.ts'
import { decodeRoutedAnswer } from '../server/group-reply.ts'
import { assistantActions } from '../shared.ts'

test('只有本轮获准的真实工具能提议变更，拒绝伪造收件人、同名重复参数和重放', async () => {
  const turn = turnActions(['egri_reply', 'egri_topics'])
  const grants = { tools: turn.tools, skills: { directory: '', names: new Set<string>() }, check() {} }
  const request = (name: string, args: string) =>
    skillPermission(grants, turn.tools, {
      subtype: 'can_use_tool',
      tool_name: 'Skill',
      input: { skill: 'local:' + name, args },
    })
  for (const [name, args] of [
    ['egri_privacy', '{"query":"activity"}'],
    ['egri_task', '{"egriTask":"track","title":"private"}'],
    ['egri_memory', '{"action":"forget","target":1,"evidence":"forget me"}'],
    ['egri_reply', '{"replyMode":"thread","recipient":"other"}'],
    ['egri_reply', '{"replyMode":"chat","replyMode":"thread"}'],
    ['egri_topics', '{"topics":[{"title":"first","summary":"ok"},{}]}'],
  ])
    assert.equal((await request(name, args)).behavior, 'deny')
  const plain = turn.finish({ answer: '**Markdown**' })
  assert.deepEqual(plain, { answer: '**Markdown**' })
  assert.equal((await request('egri_reply', '{"replyMode":"thread"}')).behavior, 'allow')
  assert.equal((await request('egri_reply', '{"replyMode":"chat"}')).behavior, 'deny')
  assert.equal(decodeRoutedAnswer(turn.finish(plain)).replyMode, 'thread')
  assert.equal(turn.finish({ error: 'aborted' }).assistantCalls, undefined)
  assert.equal(turnActions(['egri_reply']).finish(plain).assistantCalls, undefined)
  assert.equal(decodeRoutedAnswer({ answer: '{"answer":"OK","replyMode":"thread"}' }).replyMode, undefined)
  for (const action of turnActions([...assistantActions]).tools)
    assert.equal((action.schema.inputSchema as { type: string }).type, 'object')
})

test('流式回复工具按序合并分片，只有工具续答增加请求并累计用量', async (t) => {
  let count = 0
  const server = createServer(async (req, res) => {
    let data = ''
    for await (const chunk of req) data += chunk
    const body = JSON.parse(data)
    assert.deepEqual(
      body.tools.map((tool: { function: { name: string } }) => tool.function.name),
      ['egri_reply'],
    )
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (delta: object, finish_reason?: string) =>
      res.write('data: ' + JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\n\n')
    if (++count === 1) {
      send({
        tool_calls: [
          {
            index: 0,
            type: 'function',
            id: 'r1',
            function: { name: 'egri_reply', arguments: '{"replyMode":' },
          },
        ],
      })
      send({ tool_calls: [{ index: 0, function: { arguments: '"thread"}' } }] }, 'tool_calls')
    } else {
      assert.equal(body.messages.at(-1).tool_call_id, 'r1')
      send({ content: '**完成**' }, 'stop')
    }
    res.end('data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":3}}\n\ndata: [DONE]\n\n')
  })
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const result = await chatCompletion(
    { url: 'http://127.0.0.1:' + address.port, name: 'fixture', token: 'fixture' },
    undefined,
    'test',
    [],
    AbortSignal.timeout(5000),
    undefined,
    undefined,
    true,
    undefined,
    ['egri_reply'],
  )
  assert.equal(result.answer, '**完成**')
  assert.equal(validated(result, 'egri_reply')?.replyMode, 'thread')
  assert.equal(count, 2)
  assert.equal(result.usage?.input, 10)
  assert.equal(result.usage?.output, 6)
})

test('兼容模型的辅助工具参数损坏，仍保留独立正文，且不发起额外请求', async (t) => {
  let requests = 0
  t.mock.method(globalThis, 'fetch', async () => {
    requests++
    return Response.json({
      choices: [
        {
          message: {
            content: '**正常正文**',
            tool_calls: [
              { id: 'x', type: 'function', function: { name: 'egri_memory', arguments: '{"action":' } },
            ],
          },
        },
      ],
    })
  })
  const result = await chatCompletion(
    { url: 'http://127.0.0.1', name: 'fixture', token: 'fixture' },
    undefined,
    'test',
    [],
    AbortSignal.timeout(5000),
    undefined,
    undefined,
    false,
    undefined,
    ['egri_memory'],
  )
  assert.equal(result.answer, '**正常正文**')
  assert.equal(result.assistantCalls, undefined)
  assert.equal(requests, 1)
})
