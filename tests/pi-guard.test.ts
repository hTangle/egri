import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { openPiGuard, piTool } from '../server/runtime/pi/bridge.ts'
import { titledOutput } from '../server/runtime/title.ts'
import { PiReply } from '../server/runtime/pi/reply.ts'
import egriPi from '../server/runtime/pi/extension.ts'
import { acp } from '../server/runtime/acp.ts'
import { Turn } from '../server/runtime/turn.ts'
import type { Frame } from '../server/runtime/protocol.ts'

test('Pi 扩展默认阻止未知工具，按原参数询问，拒绝后不换工具重试，单轮只计新增助手用量', async (t) => {
  const guard = openPiGuard()
  t.after(() => guard.close())
  const prev = process.env
  const hooks: Record<string, (event: unknown, ctx: unknown) => unknown> = {}
  try {
    process.env = { ...prev, ...guard.env }
    egriPi({
      on: (name, fn) => {
        hooks[name] = fn as (typeof hooks)[string]
      },
    })
  } finally {
    process.env = prev
  }
  const seen: Frame[] = []
  let allow = true
  const ctx = {
    sessionManager: { getSessionId: () => 'one' },
    getContextUsage: () => ({ tokens: 44, contextWindow: 4096 }),
    ui: {
      confirm: async (title: string, message: string) => {
        seen.push({ title, method: 'confirm', message })
        return allow
      },
    },
  }
  const input = { path: 'test.txt', content: 'abc' }
  const call = (toolName: string) => hooks.tool_call({ toolName, toolCallId: 'a', input }, ctx)
  assert.ok(await call('write'))
  hooks.session_start({}, ctx)
  assert.equal(guard.verify('wrong'), false)
  assert.equal(guard.verify('one'), true)
  assert.equal(guard.usage(), undefined)
  assert.ok(await call('unknown'))
  assert.equal(await call('read'), undefined)
  assert.equal(seen.length, 0)
  assert.equal(await call('write'), undefined)
  assert.deepEqual(piTool(seen[0]), { toolName: 'write', toolCallId: 'a', input })
  allow = false
  assert.ok(await call('edit'))
  assert.ok(await call('bash'))
  assert.equal(seen.length, 2)
  const usage = { input: 5, output: 2, cacheRead: 7, cacheWrite: 3 }
  for (const role of ['assistant', 'user', 'toolResult', 'assistant'])
    hooks.message_end({ message: { role, usage, model: 'flash', provider: 'test' } }, ctx)
  assert.deepEqual(guard.usage(), {
    input: 30,
    output: 4,
    cacheRead: 14,
    cacheWrite: 6,
    context: 44,
    limit: 4096,
    pluginModel: 'test/flash',
  })
  writeFileSync(guard.env.EGRI_PI_STATUS, JSON.stringify({ id: 'other', usage }))
  assert.equal(guard.usage(), undefined)
  guard.close()
  assert.equal(existsSync(guard.env.EGRI_PI_STATUS), false)
})

test('Pi 的确认只接受结构完整的本轮工具请求，中断撤销全部待审请求，迟到的批准不再生效', (t) => {
  const guard = openPiGuard()
  t.after(() => guard.close())
  const sessionId = 'test'
  writeFileSync(
    guard.env.EGRI_PI_STATUS,
    JSON.stringify({ id: sessionId, usage: { input: 10, output: 3, cacheRead: 5, cacheWrite: 0 } }),
  )
  const plugin = { name: 'Pi', args: [], profile: 'pi' as const }
  const sent: Frame[] = []
  const run = new Turn({ native: () => {}, event: () => {}, save: () => {} })
  t.after(() => run.close())
  const link = acp(
    { agent: 'acp:pi', plugin, directory: '/tmp', text: 'check' },
    {
      ...run.output,
      write: (f) => sent.push(f),
      done: () => run.close(),
    },
    plugin,
    guard,
  )
  link.start()
  link.receive({ id: 1, result: { protocolVersion: 1 } })
  link.receive({ id: 2, result: { sessionId } })
  const options = [
    { kind: 'allow_once', optionId: 'yes' },
    { kind: 'reject_once', optionId: 'no' },
  ]
  function ask(id: number, valid = true, opts = options) {
    const message = JSON.stringify({
      toolCallId: 'tool-' + id,
      toolName: 'bash',
      input: { command: 'pwd' },
    })
    const rawInput = { method: 'confirm', title: 'Egri Pi', message: valid ? message : '{' }
    link.receive({
      id,
      method: 'session/request_permission',
      params: { sessionId, options: opts, toolCall: { toolCallId: 'ui-' + id, rawInput } },
    })
  }
  ask(10, false)
  ask(11, true, [...options, { kind: 'allow_always', optionId: 'yes' }])
  assert.equal(run.approvals.length, 0)
  for (const f of sent.slice(-2))
    assert.deepEqual(f.result, { outcome: { outcome: 'selected', optionId: 'no' } })
  ask(12)
  ask(13)
  ask(14)
  assert.equal(run.approvals.length, 3)
  assert.equal(run.usage?.input, 15)
  link.receive({ method: '$/cancel_request', params: { requestId: 13 } })
  const req = run.approvals[0]
  assert.equal(req.tool, 'bash')
  assert.deepEqual(JSON.parse(req.args), { command: 'pwd' })
  assert.equal(link.interrupt(), 'await-prompt')
  run.abort()
  assert.equal(sent.at(-3)?.method, 'session/cancel')
  assert.deepEqual(
    sent.slice(-2).map((f) => f.id),
    [12, 14],
  )
  for (const f of sent.slice(-2)) assert.deepEqual(f.result, { outcome: { outcome: 'cancelled' } })
  assert.throws(() => run.decide(req.id, true))
  assert.equal(run.approvals.length, 0)
})

test('Pi 的纯文本调用占位符不作为成功回复，普通正文保持增量输出', () => {
  const reply = new PiReply()
  const run = new Turn({ native: () => {}, event: () => {}, save: () => {} })
  let seen = ''
  let title = ''
  const out = titledOutput(
    {
      ...run.output,
      delta: (_key: string, text: string) => {
        seen += text
      },
    },
    (v) => {
      title = v
    },
  )
  for (const value of [
    '[工具调用: edit]',
    '<!--egri-title:编辑-->\n<parameter name="path">a</parameter>\n</function>',
    '<｜｜DSML｜｜ calls>test</｜｜DSML｜｜ calls>',
  ]) {
    for (const ch of value) reply.delta(out, 'one', ch)
    assert.ok(reply.finish(out, 'one'))
    assert.equal(seen, '')
  }
  assert.equal(title, '编辑')
  assert.equal(reply.hasBody, false)
  reply.delta(out, 'title', '<!--egri-title:只有标题-->')
  assert.equal(reply.finish(out, 'title'), false)
  assert.equal(reply.hasBody, false)
  for (const chunk of ['[说明]', '引用 [工具调用: edit]', '。']) reply.delta(out, 'two', chunk)
  assert.equal(seen, '[说明]引用 [工具调用: edit]。')
  assert.equal(reply.finish(out, 'two'), false)
  run.close()
})
