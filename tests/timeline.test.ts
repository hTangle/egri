import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { realpathSync } from 'node:fs'
import { setImmediate as tick } from 'node:timers/promises'
import { Runtime } from '../server/runtime/manager.ts'
import { Store, secret } from '../server/store.ts'
import type { MessagePage, RemoteDetail, ToolStep } from '../shared.ts'
import { prepend, reconcile } from '../src/remote-messages.ts'

const directory = realpathSync(tmpdir())
const options = { roots: [directory], files: { claude: 'fixture' } }
const create = (runtime: Runtime) =>
  (runtime.request({ op: 'spawn', id: 'local', agent: 'claude', directory }) as { id: string }).id

test('长轮次分页保留整个步骤组和对话，展开只返回所属会话的脱敏步骤', async (t) => {
  const store = new Store(':memory:', secret())
  t.after(() => store.db.close())
  const r = new Runtime(store, {
    ...options,
    run: async (_, p, out) => {
      for (let i = 0; i < Number(p.text); i++)
        out.step(String(i), {
          name: 'Bash',
          input: { command: 'echo ' + i },
          output: i === 1 ? 'password=sample' : 'x'.repeat(1800),
          status: 'completed',
        })
      out.finish('end', '处理完毕')
    },
  })
  const id = create(r),
    other = create(r)
  const page = () => r.request({ op: 'detail', id, timeline: true }) as RemoteDetail
  for (const count of [4, 508, 520]) {
    r.request({ op: 'send', id, text: String(count) })
    await tick()
  }
  const tail = page()
  assert.equal(tail.messages.length, 1032)
  assert.equal(tail.messages[0].text, '508')
  assert.equal(tail.messages.filter((m) => m.step).length, 1028)
  assert.ok(tail.before)
  const prefix = r.request({ op: 'older', id, timeline: true, before: tail.before }) as MessagePage
  assert.equal(prefix.messages.length, 6)
  assert.equal(prefix.before, undefined)
  assert.equal(prefix.messages[1].stepPreview, 'echo 0')
  const full = prepend(tail, prefix)
  assert.equal(new Set(full.messages.map((m) => m.id)).size, 1038)
  assert.equal(full.messages.length, 1038)
  const row = tail.messages[1]
  assert.equal(row.step?.output, undefined)
  assert.equal(row.stepPreview, 'echo 0')
  const payload = { op: 'stepDetail', id, seq: row.seq }
  assert.equal((r.request(payload) as ToolStep).output, 'x'.repeat(1800))
  assert.throws(() => r.request({ ...payload, id: other }), /找不到/)
  assert.throws(() => r.request({ ...payload, seq: tail.messages[0].seq }), /找不到/)
  assert.throws(() => r.request(payload, () => {}, 'feishu'), /工作台/)
  assert.doesNotMatch(JSON.stringify(r.request({ ...payload, seq: tail.messages[2].seq })), /sample/)
  assert.doesNotMatch(JSON.stringify(tail), /sample|x{500}/)
  r.request({ op: 'send', id, text: '2' })
  await tick()
  const refreshed = reconcile(full, page(), [])
  assert.equal(refreshed.messages.length, 1042)
  assert.equal(refreshed.messages.at(-3)?.stepPreview, 'echo 0')
  assert.equal(refreshed.messages.at(-2)?.step?.command, 'echo 1')
  assert.match(refreshed.messages.at(-2)!.step!.output!, /已隐藏/)
  assert.equal(refreshed.before, undefined)
  // As a page boundary rolls over, keep the initial page too, even if the user
  // hasn't manually loaded older history. A missed page must retain its cursor.
  const narrow = {
    ...tail,
    before: { seq: tail.messages[100].seq!, at: 1, epoch: 0 },
    messages: tail.messages.slice(100),
  }
  assert.deepEqual(reconcile(tail, narrow, [], true).messages, tail.messages)
  const gap = { ...tail, messages: [tail.messages[0], tail.messages.at(-1)!] }
  assert.deepEqual(reconcile(gap, narrow, [], true).messages, narrow.messages)
  await r.shutdown()
})

test('单轮超过两千步仍逐条落库，翻页合并和迟到的工具结果不会丢失或重复', async (t) => {
  const store = new Store(':memory:', secret())
  t.after(() => store.db.close())
  const runtime = new Runtime(store, {
    ...options,
    run: async (_, __, out) => {
      for (let i = 0; i < 2201; i++)
        out.step(String(i), { name: '测试' + i, status: 'completed', input: { command: 'echo ' + i } })
      out.step('0', { output: '补充输出', status: 'completed' })
      out.step('2200', { output: '最后的输出', status: 'completed' })
      out.finish('answer', '完成')
    },
  })
  const id = create(runtime)
  runtime.request({ op: 'send', id, text: '开始' })
  await tick()
  const tail = runtime.detail(id, true)
  assert.ok(tail.before)
  const prefix = runtime.request({ op: 'older', id, timeline: true, before: tail.before }) as MessagePage
  const full = prepend(tail, prefix)
  assert.equal(full.before, undefined)
  assert.equal(full.messages.length, 2203)
  assert.equal(new Set(full.messages.map((m) => m.id)).size, 2203)
  assert.equal(full.messages[1].step?.command, 'echo 0')
  assert.equal(full.messages[1].step?.output, '补充输出')
  assert.equal(full.messages.at(-2)?.step?.output, '最后的输出')
  await runtime.shutdown()
})
