import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { titleRequest, titledOutput, splitTitle } from '../server/runtime/title.ts'
import { Turn } from '../server/runtime/turn.ts'
import { transcript, entry } from '../server/runtime/history/types.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { Store, secret } from '../server/store.ts'
import { topicFixture } from './topic-fixture.ts'

const header = '接口限流与退避重试'
const input = '{\n  "title": "不应直接采用", "code":429\n}\n怎么处理？'
const answer = '等待 30 秒后再试。'
const marker = '<!--egri-title:' + header + '-->'
const raw = answer + '\n' + marker

test('首行标题跨帧立即发布，后面的正文、完整终稿及其他消息不重复命名', () => {
  for (const full of [true, false]) {
    for (const prefix of [marker, '  <!-- egri-title：' + header + ' -->']) {
      const saved: string[] = [],
        titles: string[] = [],
        events: string[] = []
      const turn = new Turn({
        native() {},
        event(m) {
          if (m) events.push(m.text)
        },
        save: (m) => saved.push(m.text),
      })
      const out = titledOutput(turn.output, (value) => titles.push(value))
      for (const ch of prefix.slice(0, -1)) out.delta('a', ch)
      assert.deepEqual(titles, [])
      out.delta('a', '>')
      assert.deepEqual(titles, [header])
      assert.deepEqual(events, [])
      for (const ch of '\r\n' + answer) out.delta('a', ch)
      assert.ok(events.length && events.every((s) => answer.startsWith(s)))
      out.finish('a', full ? prefix + '\r\n' + answer : undefined)
      out.finish('b', '<!--egri-title:意外的重复标题-->\n另一条')
      assert.deepEqual(saved, [answer, '另一条'])
      assert.deepEqual(titles, [header])
      turn.close()
    }
  }
})

test('工具执行前即持久化标题，后续失败时保留，且不产生空答复', async (t) => {
  const store = new Store(':memory:', secret())
  const directory = realpathSync(tmpdir())
  const runtime = new Runtime(store, {
    roots: [directory],
    files: { claude: 'test' },
    run: async (_, p, out) => {
      if (p.requestTitle) out.delta('first', marker)
      out.finish('first')
      return '执行失败'
    },
  })
  t.after(async () => {
    await runtime.shutdown()
    store.db.close()
  })
  const { id } = runtime.request({ op: 'spawn', agent: 'claude', id: 'local', directory }) as { id: string }
  let early = false
  const stop = runtime.subscribe(id, () => {
    const session = runtime.index().sessions.find((s) => s.id === id)!
    if (session.thinking && session.title === header) early = true
  })
  await runtime.request({ op: 'send', id, text: input })
  await tick()
  stop()
  assert.ok(early)
  assert.equal(runtime.detail(id).session.title, header)
  assert.deepEqual(
    runtime.detail(id).messages.map((m) => m.role),
    ['user', 'error'],
  )
})

test('标题分隔符任意分片，正文照常流式到达，完整终稿和仅增量两种协议都不泄漏标题', () => {
  for (const full of [true, false])
    for (const response of [raw, answer + '\r\n<!-- egri-title: ' + header + ' -->\n']) {
      for (let n = 1; n < response.length; n++) {
        const events: string[] = [],
          saved: string[] = [],
          titles: string[] = []
        const turn = new Turn({
          native() {},
          event: (m) => {
            if (m) events.push(m.text)
          },
          save: (m) => saved.push(m.text),
        })
        const out = titledOutput(turn.output, (t) => titles.push(t))
        out.delta('m', response.slice(0, n))
        out.delta('m', response.slice(n))
        out.finish('m', full ? response : undefined)
        assert.ok(events.length > 0 && events.every((s) => answer.startsWith(s)))
        assert.deepEqual(saved, [answer])
        assert.deepEqual(titles, [header])
        turn.close()
      }
    }
})

test('普通 HTML 和正文保留，凭据、网址、占位符和超长标题不接受', () => {
  const text = '正常答复 <!-- other -->\n\n1 < 2'
  assert.equal(splitTitle(text).body, text)
  assert.equal(splitTitle(answer + '\n<!--egri-title:中途截断').body, answer)
  assert.equal(splitTitle(answer + '\n<!--egri-title:中途截断').title, undefined)
  const code = '```html\n' + marker + '\n```\n' + '正常答复'.repeat(300)
  assert.equal(splitTitle(code).body, code)
  const saved: string[] = []
  const turn = new Turn({ native() {}, event() {}, save: (m) => saved.push(m.text) })
  const stream = titledOutput(turn.output, () => assert.fail('正文示例不可用于命名'))
  stream.delta('m', code)
  stream.finish('m')
  turn.close()
  assert.deepEqual(saved, [code])
  for (const t of ['password=example', '标题', 'https://example.org', 'a'.repeat(120), '', '示例\u202e']) {
    const result = splitTitle(answer + '\n<!--egri-title:' + t + '-->')
    assert.equal(result.body, answer)
    assert.ok(!result.title)
  }
})

test('缺失标题只在下次正常消息附带请求，保留手动命名和重启后的标题，不补调模型', async (t) => {
  const store = new Store(':memory:', secret())
  t.after(() => store.db.close())
  const directory = realpathSync(tmpdir())
  const options = { roots: [directory], files: { claude: 'test' } }
  const requested: boolean[] = []
  const runtime = new Runtime(store, {
    ...options,
    run: async (_, p, out) => {
      requested.push(!!p.requestTitle)
      out.finish(
        'm',
        p.text === '缺失' ? answer : p.text === input ? raw : answer + '\n<!--egri-title:后续任务标题-->',
      )
    },
  })
  const create = () =>
    (runtime.request({ op: 'spawn', id: 'local', directory, agent: 'claude' }) as { id: string }).id
  const send = async (id: string, text: string) => {
    await runtime.request({ op: 'send', id, text })
    await tick()
  }
  const id = create(),
    other = create(),
    missing = create()
  runtime.request({ op: 'rename', id: other, title: '我的标题' })
  await send(id, input)
  assert.equal(runtime.detail(id).session.title, header)
  assert.deepEqual(
    runtime.detail(id).messages.map((m) => m.text),
    [input, answer],
  )
  await send(id, '新问题')
  await send(other, input)
  await send(missing, '缺失')
  assert.doesNotMatch(runtime.detail(missing).session.title, /未命名/)
  await send(missing, '/status')
  await send(missing, '继续')
  await send(missing, '下一步')
  assert.deepEqual(requested, [true, false, false, true, false, true, false])
  assert.equal(store.db.prepare('select count(*) as n from calls').get()?.n, 7)
  await runtime.shutdown()
  const next = new Runtime(store, options)
  assert.equal(next.detail(id).session.title, header)
  assert.equal(next.detail(other).session.title, '我的标题')
  assert.equal(next.detail(missing).session.title, '后续任务标题')
  await next.shutdown()
})

test('原生记录去掉首轮附注和标题，保留原问题，标题不进入飞书话题', async (t) => {
  const original = input + '\n\n' + titleRequest
  const content = transcript(entry('n', '', original, 0), [
    { role: 'user', time: 1, text: original },
    { role: 'agent', time: 2, text: raw },
  ])
  assert.deepEqual(
    content.lines.map((m) => m.text),
    [input, answer],
  )
  assert.doesNotMatch(content.entry.preview, /egri-title/)
  assert.equal(splitTitle(marker + '\n' + answer).body, answer)
  const f = await topicFixture(async (_, p, out) => {
    assert.equal(p.requestTitle, true)
    for (const s of marker + '\n' + answer) out.delta('k', s)
    out.finish('k')
  })
  t.after(f.close)
  const id = f.create()
  await f.request(f.enable(id))
  await f.send(id, '怎样退避')
  assert.equal(f.runtime.detail(id).session.title, header)
  assert.deepEqual(
    f.replies.map((r) => r.text),
    [answer],
  )
  assert.doesNotMatch(JSON.stringify([f.roots, f.replies, f.patches]), /egri-title|接口限流与退避重试/)
})

test('首轮已获得原生 ID 后中断，重启及旧版未命名会话都能随下一轮补取标题', async (t) => {
  const store = new Store(':memory:', secret())
  t.after(() => store.db.close())
  const directory = realpathSync(tmpdir())
  const options = { roots: [directory], files: { claude: 'test' }, snapshots: false }
  const first = new Runtime(store, {
    ...options,
    run: async (_, p, out, signal) => {
      assert.equal(p.requestTitle, true)
      out.native('native-' + p.text)
      await new Promise<void>((done) => signal.addEventListener('abort', () => done(), { once: true }))
    },
  })
  const ids: string[] = []
  for (const label of ['active', 'legacy', 'manual']) {
    const { id } = first.request({ op: 'spawn', id: 'local', directory, agent: 'claude' }) as { id: string }
    ids.push(id)
    first.request({ op: 'send', id, text: label })
    await tick()
    first.request({ op: 'action', id, action: 'abort' })
    await tick()
    assert.equal(first.detail(id).session.thinking, false)
    assert.equal(first.detail(id).session.nativeId, 'native-' + label)
    assert.doesNotMatch(first.detail(id).session.title, /未命名/)
    if (label === 'manual') first.request({ op: 'rename', id, title: '保留标题' })
    if (label === 'legacy')
      store.db
        .prepare(
          "UPDATE runtime_sessions SET json=json_remove(json_set(json,'$.title',?),'$.titlePending') WHERE id=?",
        )
        .run('未命名会话 · ' + id.slice(0, 8), id)
  }
  await first.shutdown()
  const calls: boolean[] = []
  const next = new Runtime(store, {
    ...options,
    run: async (_, p, out) => {
      calls.push(!!p.requestTitle)
      out.finish('m', marker + '\n' + answer)
    },
  })
  t.after(() => next.shutdown())
  for (const id of ids) {
    await next.request({ op: 'send', id, text: '继续' })
    await tick()
    assert.equal(next.detail(id).session.title, id === ids[2] ? '保留标题' : header)
  }
  assert.deepEqual(calls, [true, true, false])
  assert.equal(store.db.prepare('select count(*) n from calls').get()?.n, 6)
})
