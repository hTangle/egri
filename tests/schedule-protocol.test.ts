import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, realpathSync } from 'node:fs'
import { setImmediate as settle } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { chatCompletion } from '../server/chat-completion.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { claudeSchedule, openScheduleMcp } from '../server/runtime/schedule-mcp.ts'
import { serviceName, toolName, toolTiming, type ScheduleTool } from '../server/runtime/schedule-tool.ts'
import { Store, secret } from '../server/store.ts'
import { timingLabel } from '../shared.ts'

function fake() {
  const calls: unknown[] = []
  const tool: ScheduleTool = {
    call: (value) => {
      calls.push(value)
      return { text: '已查询' }
    },
    receipt: () => undefined,
  }
  return { calls, tool }
}

test('Claude 控制流只接收 Egri 的 MCP 请求，工具响应关联到原请求', () => {
  const { tool, calls } = fake()
  const messages: Record<string, unknown>[] = []
  const server = claudeSchedule(tool, (m) => messages.push(m))
  server.init()
  assert.deepEqual(messages[0].request, { subtype: 'initialize', sdkMcpServers: [serviceName] })
  const request = {
    subtype: 'mcp_message',
    server_name: serviceName,
    message: { id: 4, method: 'tools/call', params: { name: toolName, arguments: { action: 'list' } } },
  }
  const event = { type: 'control_request', request_id: 'r1', request }
  assert.equal(server.receive({ ...event, request: { ...request, server_name: 'another' } }), false)
  assert.equal(server.receive(event), true)
  assert.deepEqual(calls, [{ action: 'list' }])
  assert.deepEqual(messages[1].response, {
    subtype: 'success',
    request_id: 'r1',
    response: {
      mcp_response: {
        jsonrpc: '2.0',
        id: 4,
        result: { content: [{ type: 'text', text: '已查询' }], isError: false },
      },
    },
  })
})

test('Codex 和 OpenCode 的 stdio 桥只开放定时工具，关闭后移除套接字', async () => {
  const { tool, calls } = fake()
  const bridge = await openScheduleMcp(tool)
  const client = new Client({ name: 'test', version: '1' })
  try {
    await client.connect(new StdioClientTransport({ ...bridge.config, env: {}, stderr: 'ignore' }))
    const list = await client.listTools()
    assert.deepEqual(
      list.tools.map((t) => t.name),
      [toolName],
    )
    const result = await client.callTool({ name: toolName, arguments: { action: 'list' } })
    assert.deepEqual(result.content, [{ type: 'text', text: '已查询' }])
    assert.deepEqual(calls, [{ action: 'list' }])
  } finally {
    await bridge.close()
    await client.close()
  }
  assert.equal(existsSync(bridge.config.args[1]), false)
})

test('兼容模型使用原生 function 调用并合计用量，不提供工具时不允许调用', async (t) => {
  const { tool, calls } = fake()
  const bodies: { tools?: { function: { name: string } }[]; messages: unknown[] }[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    bodies.push(body)
    const message =
      body.messages.length === 2
        ? {
            content: null,
            tool_calls: [
              {
                type: 'function',
                id: 'list-1',
                function: { name: toolName, arguments: '{"action":"list"}' },
              },
            ],
          }
        : { content: '结果' }
    return Response.json({
      choices: [{ message }],
      usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 2 } },
    })
  })
  const ask = (schedule?: ScheduleTool) =>
    chatCompletion(
      { url: 'http://127.0.0.1', name: 'test', token: 'test' },
      undefined,
      'test',
      [{ role: 'user', content: '查看任务' }],
      new AbortController().signal,
      undefined,
      schedule,
    )
  assert.deepEqual(await ask(tool), { answer: '结果', usage: { input: 20, output: 10, cacheRead: 4 } })
  assert.equal(bodies[0].tools?.[0].function.name, toolName)
  assert.deepEqual(bodies[1].messages.at(-1), { role: 'tool', tool_call_id: 'list-1', content: '已查询' })
  await assert.rejects(ask())
  assert.equal(bodies[2].tools, undefined)
  assert.deepEqual(calls, [{ action: 'list' }])
})

test('定时参数损坏不执行半批操作，保留独立正文、用量，不补调或谎报成功', async (t) => {
  const { tool, calls } = fake()
  let count = 0
  const content = [
    '凌晨有维护窗口。',
    '已为你创建 PRIVATE',
    '{"answer":"周五有维护窗口。","memory":{"text":"PRIVATE"}}',
  ]
  const bad = ['{"action":', '{"action":"list","action":"cancel"}', '{"action":"invalid"}']
  t.mock.method(globalThis, 'fetch', async () => {
    const i = count++
    const tool_calls = ['{"action":"list"}', bad[i]].map((args, index) => ({
      id: String(index),
      function: { name: toolName, arguments: args },
    }))
    return Response.json({
      choices: [{ message: { content: content[i], tool_calls } }],
      usage: { prompt_tokens: 9, completion_tokens: 7 },
    })
  })
  for (const [i, text] of content.entries()) {
    const resp = await chatCompletion(
      { url: 'http://127.0.0.1', name: 'test', token: 'test' },
      undefined,
      'test',
      [{ role: 'user', content: text }],
      new AbortController().signal,
      undefined,
      tool,
    )
    assert.match(resp.answer!, /未执行/)
    assert.doesNotMatch(resp.answer!, /PRIVATE|memory/)
    if (i !== 1) assert.match(resp.answer!, /维护窗口/)
    assert.equal(resp.usage?.output, 7)
  }
  assert.equal(count, 3)
  assert.deepEqual(calls, [])
})

test('时间范围在改期时保留，可以单独变更和清除', () => {
  const c = toolTiming(
    { action: 'create', cron: '15 9 * * 1#2', from: '2027-01-01', until: '2027-12-31' },
    'Asia/Shanghai',
  )
  assert.match(timingLabel(c), /每月第二个周一 09:15/)
  const changed = toolTiming({ action: 'update', cron: '30 15 * * 2,4' }, 'UTC', c)
  assert.deepEqual(changed, { ...c, expression: '30 15 * * 2,4' })
  assert.deepEqual(toolTiming({ action: 'update', until: null }, 'UTC', changed), {
    ...changed,
    until: undefined,
  })
  assert.throws(() => toolTiming({ action: 'create', cron: '0 10 * * *', afterMinutes: 10 }, 'UTC'))
})

test('网页直接发送和排队都不提供定时工具，无法伪造飞书来源', async (t) => {
  const store = new Store(':memory:', secret())
  const directory = realpathSync(process.cwd())
  const turns: (ScheduleTool | undefined)[] = []
  const runtime = new Runtime(store, {
    roots: [directory],
    files: { codex: 'test' },
    run: async (_, p, out) => {
      out.native(p.nativeId || 'stub')
      turns.push(p.schedule)
      out.finish('1', 'ok')
      return undefined
    },
  })
  t.after(async () => {
    await runtime.shutdown()
    store.db.close()
  })
  const { id } = runtime.request({ op: 'spawn', agent: 'codex', id: 'local', directory }) as { id: string }
  runtime.request({ op: 'send', id, text: '每天上午10点帮我检查最新提交' })
  runtime.request({
    op: 'send',
    id,
    text: '每周二和周四三点半提醒我',
    delivery: 'queue',
    zone: 'Europe/Paris',
  })
  await settle()
  const { schedules } = runtime.request({ op: 'schedule', action: 'list' }) as {
    schedules: { timing: { zone: string } }[]
  }
  assert.deepEqual(turns, [undefined, undefined])
  assert.throws(() => runtime.request({ op: 'send', id, text: '每天提醒', source: 'feishu' }))
  assert.deepEqual(schedules, [])
})
