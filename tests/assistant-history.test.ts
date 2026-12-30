import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assistantDefaults, assistantLimits } from '../shared.ts'
import { consultationHistory, excerpt } from '../server/consultation-history.ts'
import { pagedAction, queryPages } from '../server/query-pages.ts'

const user = (content: string) => ({ role: 'user' as const, content })
const assistant = (content: string) => ({ role: 'assistant' as const, content })
const noise = Array.from({ length: 60 }, (_, i) => (i % 2 ? assistant : user)('N' + i))
const schema = { name: 'readonly_bash', description: '', inputSchema: {} }

test('远处的命中和上下句按时间返回，默认不塞满历史，范围和预算同时生效', () => {
  const question = user('青枫 QX7731 之前定的时间？')
  const messages = [user('青枫 QX7731'), assistant('周五下午'), ...noise, question]
  const { initial } = consultationHistory(messages, assistantDefaults)
  assert.deepEqual(initial, [...messages.slice(0, 2), ...noise.slice(-4), question])
  for (const limits of [
    { searchMessages: 30 },
    { searchMessages: 0 },
    { historyMessages: 5 },
    { historyMessages: 1 },
    { historyChars: 0 },
  ]) {
    const result = consultationHistory(messages, { ...assistantDefaults, ...limits })
    assert.equal(result.initial.at(-1), question)
    assert.ok(!JSON.stringify(result.initial).includes('周五下午'))
    assert.equal(result.lookup?.('青枫', 5, 1000).length ?? 0, 0)
    if (limits.historyChars === 0 || limits.historyMessages === 1)
      assert.deepEqual(result.initial, [question])
  }
  const old = assistantLimits({
    assistantLimits: { historyMessages: 14, historyChars: 12000, toolChars: 24000, bashSeconds: 18 },
  })
  assert.deepEqual(consultationHistory(messages, old).initial, messages.slice(-14))
})

test('同轮补查共用总条数和字符数，用完不会再取或重复取，整条处理敏感信息后再截取', () => {
  const question = user('核对记录')
  const history = [
    user('海棠 ' + 'A'.repeat(200)),
    assistant('星河\nAPI_TOKEN=private-value\n/home/hidden/project'),
    ...noise,
    question,
  ]
  const { initial, lookup } = consultationHistory(history, {
    ...assistantDefaults,
    historyMessages: 7,
    historyChars: 92,
  })
  assert.ok(lookup)
  assert.equal(initial.length, 5)
  const extra = lookup('星河', 1, 200)
  assert.equal(extra.length, 1)
  assert.match(extra[0].content, /星河/)
  assert.doesNotMatch(extra[0].content, /private-value|hidden/)
  assert.deepEqual(lookup('星河', 2, 200), [])
  const other = lookup('海棠', 2, 200)
  assert.equal(other.length, 1)
  assert.equal([...initial.slice(0, -1), ...extra, ...other].map((i) => i.content).join('').length, 92)
  assert.deepEqual(lookup('N30', 5, 1000), [])
})

test('单条过长定位命中处，避免切开 Unicode 字符', () => {
  const text = '😄'.repeat(2500) + ' release_key OK ' + '😄'.repeat(2000)
  const { initial } = consultationHistory([assistant(text), user('release_key')], {
    ...assistantDefaults,
    historyChars: 101,
  })
  assert.match(initial[0].content, /release_key OK/)
  for (let i = 0; i <= 101; i++) {
    const line = excerpt(text, i, 5000)
    assert.ok(line.length <= i && !/[\uD800-\uDFFF]/u.test(line))
  }
})

test('主动选页、首尾自动摘录、跨页命中和多关键词都受同一回传预算约束', () => {
  const text =
    'HEAD' +
    'x'.repeat(194) +
    'Match' +
    'y'.repeat(197) +
    'z'.repeat(200) +
    'second' +
    'n'.repeat(800) +
    'END'
  const auto = queryPages(text, 'second', 1000, { size: 200 })
  assert.match(auto, /HEAD/)
  assert.match(auto, /second/)
  assert.match(auto, /END/)
  const result = queryPages(text, '', 1000, { match: ['MATCH', 'second'], size: 200 })
  assert.match(result, /第 1 页/)
  assert.match(result, /第 2 页/)
  assert.match(result, /第 4 页/)
  assert.doesNotMatch(result, /第 3 页|END/)
  assert.match(queryPages(text, '', 1000, { size: 200, match: 'missing' }), /未检索到/)
  assert.match(queryPages(text, '', 1000, { size: 200, pages: [52] }), /超出范围/)
  assert.match(queryPages('等待查询结果超时，未取得完整结果。', '', 1000, { match: 'missing' }), /超时/)
  const clipped = queryPages('🚦'.repeat(5000), '', 1001, { size: 201, pages: [1, -1, 2, 3, 4, 5, 6] })
  assert.ok(clipped.length <= 1001 && !/[\uD800-\uDFFF]/u.test(clipped))
})

test('原工具一次调用内补充历史和前一次页码，不重放命令，不跨工具或轮次缓存', async () => {
  const calls: unknown[] = []
  const action = {
    schema,
    async call(args: unknown) {
      calls.push(args)
      return calls.length === 1 ? 'a'.repeat(200) + 'MIDDLE' + 'b'.repeat(194) + 'END' : 'OK'
    },
  }
  const tool = pagedAction(action, '', 2100, [], (words, n, max) => {
    assert.deepEqual([words, n, max], ['旧值', 2, 525])
    return [assistant('已记录')]
  })
  for (const view of [
    { pages: [0] },
    { size: 0 },
    { history: ' ' },
    { match: [] },
    { previous: [-4100] },
    { take: 101 },
    { bogus: 2 },
  ]) {
    await assert.rejects(tool.call({ command: 'not executed', view }))
  }
  const first = await tool.call({ command: 'one', view: { size: 200, pages: [1, -1] } })
  assert.doesNotMatch(first, /MIDDLE/)
  assert.match(first, /END/)
  const second = await tool.call({
    command: 'two',
    view: { size: 600, previous: [2], history: '旧值', take: 2 },
  })
  assert.match(second, /MIDDLE/)
  assert.match(second, /已记录/)
  assert.doesNotMatch(second, /END/)
  assert.ok(second.length <= 2100)
  assert.deepEqual(calls, [{ command: 'one' }, { command: 'two' }])
  assert.equal(
    await pagedAction(action, '', 2000, []).call({ command: 'three', view: { previous: [2] } }),
    'OK',
  )
})

test('长输出分页前隐藏跨页凭据和本机目录', async () => {
  const tool = pagedAction(
    {
      schema,
      async call() {
        return 'x'.repeat(192) + '\napi_key=hiddenvalue\n/Users/person/private/project\n' + 'y'.repeat(220)
      },
    },
    '',
    2000,
    [],
  )
  const output = await tool.call({ command: 'show', view: { pages: [1, 2, 3], size: 200 } })
  assert.doesNotMatch(output, /hiddenvalue|person|project|api_key/)
  assert.match(output, /已隐藏/)
})
