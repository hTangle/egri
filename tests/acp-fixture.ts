// Offline child process for the plugin tests. No shell, model or network.
import { createInterface } from 'node:readline'
import assert from 'node:assert/strict'

const sessionId = 'egri-acp-' + process.argv[2]
const emit = (frame: object) => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }))
const text = (text: string) =>
  emit({
    method: 'session/update',
    params: {
      sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    },
  })
let loaded = false
const model = (currentValue: string) => ({
  configOptions: [{ id: 'selected', category: 'model', currentValue }],
})
const mode = process.argv[2]
assert.equal(process.env.OPENAI_API_KEY, undefined)
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params: p, result } = JSON.parse(line)
  if (method === 'initialize') {
    emit({
      id,
      result: {
        protocolVersion: mode === 'wrong-version' ? 2 : 1,
        agentCapabilities: { loadSession: mode !== 'no-load' },
        agentInfo: { name: mode === 'wrapped-pi' ? 'pi-acp' : 'fixture', version: '1.0.3' },
      },
    })
  } else if (method === 'session/new' || method === 'session/load') {
    loaded = method === 'session/load'
    if (loaded) assert.equal(p.sessionId, sessionId)
    assert.equal(p.cwd, process.cwd())
    assert.deepEqual(p.mcpServers, [])
    emit({ id, result: { sessionId, ...model('default') } })
  } else if (method === 'session/set_config_option') {
    assert.equal(p.configId, 'selected')
    emit({ id, result: model(mode === 'wrong-model' ? 'wrong' : p.value) })
  } else if (method === 'session/prompt') {
    assert.equal(p.sessionId, sessionId)
    text(loaded ? '已续接' : '已连接')
    emit({
      id: 44,
      method: 'session/request_permission',
      params: {
        sessionId,
        toolCall: { toolCallId: 'r1', name: 'Read', rawInput: { path: 'readme.txt' } },
        options: [
          { kind: 'allow_once', optionId: 'ok' },
          { kind: 'reject_once', optionId: 'no' },
        ],
      },
    })
  } else if (id === 44) {
    text(result.outcome.optionId === 'ok' ? '，允许一次' : '，已拒绝')
    emit({
      id: 3,
      result: {
        stopReason: 'end_turn',
        usage: { totalTokens: 42, inputTokens: 30, outputTokens: 4, cachedReadTokens: 8 },
      },
    })
  } else if (method === 'session/cancel') {
    emit({ id: 3, result: { stopReason: 'cancelled' } })
  } else assert.fail('unexpected request')
}
