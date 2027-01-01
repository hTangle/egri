import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { hiddenContent, redactChat } from '../server/runtime/chat-redaction.ts'
import { credential, shareableApproval } from '../server/runtime/steps.ts'
import { topicFixture } from './topic-fixture.ts'

const value = 'dummySessionText.314159'
const summary = '**排查结论**：客户端重试。'
const log = '\x60invalid auth token: ' + value + '\x60'
const report =
  summary + '\n\n- 日志 ' + log + ' 出现多次。\n- 同一值 ' + value + ' 已失效。\n\n建议刷新客户端。'

test('redaction retains diagnosis and formatting while masking every copy of a value', () => {
  const safe = redactChat(report)
  assert.match(safe, /invalid auth token/)
  assert.ok(safe.includes(summary) && safe.includes('建议刷新客户端。'))
  assert.ok(!safe.includes(value) && !safe.includes('工作台'))
  assert.equal(credential.test(safe), false)
  assert.equal(redactChat(safe), safe)
  assert.equal(redactChat('统计 Token 消耗和缓存命中率'), '统计 Token 消耗和缓存命中率')
  assert.equal(shareableApproval('tool', report), false)
  assert.equal(credential.test(report), true)
})

test('masks opaque values before Markdown, withholding ambiguous material', () => {
  for (const input of [
    'token=' + value,
    '**token**: ' + value,
    '**token:** ' + value,
    'Token：' + value,
    'https://example.invalid/?token=' + value + '&mode=view',
    'password="' + value + '"',
    '{"api_key":"' + value + '"}',
    'Authorization: Bearer ' + value,
    'Cookie: sid=' + value + '; foo=extra-private',
    'Bearer ' + value,
    'https://user:' + value + '@example.invalid/demo',
    'run --token ' + value,
    '-----BEGIN ' + 'PRIVATE KEY-----\n' + value + '\n-----END ' + 'PRIVATE KEY-----',
    'token: \x60' + value + '\x60',
  ]) {
    const safe = redactChat(value + '\n' + input + '\n' + summary)
    assert.ok(safe.includes(summary), input)
    assert.ok(!safe.includes(value) && !safe.includes('extra-private'), input)
    assert.equal(credential.test(safe), false)
  }
  assert.equal(redactChat('password="unclosed\ncontinued'), hiddenContent)
  assert.ok(!redactChat('-----BEGIN ' + 'PRIVATE KEY-----\n' + value).includes(value))
})

test('offline sync, restart and clipped history see only the masked copy, never the raw value', async (t) => {
  let runs = 0
  const full =
    summary + '\n\n重复值 ' + value + '\n\n' + '内容'.repeat(3000) + '\n\n' + log + '\n\n解决方案'
  const f = await topicFixture(async (_file, _p, out) => {
    out.native('native')
    runs++
    out.finish('result', full)
    return undefined
  })
  t.after(f.close)
  const id = f.create()
  await f.request(f.enable(id))
  f.status('connecting')
  await f.send(id, '诊断 ' + log)
  const pending = f.store.outbox.all()
  assert.equal(pending.length, 2)
  assert.ok(!JSON.stringify(pending).includes(value))
  assert.ok(f.runtime.detail(id).messages.some((m) => m.text.includes(value)))
  await f.app.close()
  const next = await f.boot()
  try {
    await tick()
    assert.equal(f.store.outbox.all().length, 0)
    assert.equal(runs, 1)
    assert.equal(f.roots.length, 1)
    assert.ok(f.replies.length >= 2)
    const text = f.replies.map((r) => r.text).join('')
    assert.ok(text.includes('排查结论') && text.includes('解决方案'))
    assert.ok(f.replies.every((r) => r.tag === 'md'))
    await next.receive(f.roots[0].id, '!history')
    assert.match(f.replies.at(-1)!.text, /排查结论/)
    assert.ok(!JSON.stringify([f.roots, f.replies]).includes(value))
    assert.ok(!text.includes('工作台'))
  } finally {
    await next.app.close()
  }
})

test('a token split at sync activation is not sent as a bare continuation', async (t) => {
  let finish!: () => void
  const f = await topicFixture(async (_file, _p, out) => {
    out.native('native')
    out.delta('stream', 'earlier invalid auth token: ' + value.slice(0, 4))
    await new Promise<void>((r) => {
      finish = r
    })
    out.delta('stream', value.slice(4) + '\n结论')
    out.finish('stream')
    return undefined
  })
  t.after(f.close)
  const id = f.create()
  await f.send(id, '开始前')
  await f.request(f.enable(id))
  finish()
  await tick()
  assert.match(f.replies[0].text, /结论/)
  assert.ok(!JSON.stringify([f.roots, f.replies]).includes(value.slice(4)))
  assert.doesNotMatch(JSON.stringify(f.replies), /earlier/)
})

test('masked Markdown stays safe across an interrupted multi-part send', async (t) => {
  const f = await topicFixture()
  t.after(f.close)
  const id = f.create()
  await f.request(f.enable(id))
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  f.flags.throttleAt = 2
  await f.send(id, summary + '\n\n' + value + '\n\n' + '更多'.repeat(5000) + '\n\n' + log + '\n\n结束')
  const jobs = f.store.outbox.all()
  assert.ok(jobs.some((j) => j.part === 1 && j.parts?.length))
  assert.ok(!JSON.stringify(jobs).includes(value))
  t.mock.timers.tick(1000)
  await tick()
  await tick()
  assert.equal(f.store.outbox.all().length, 0)
  assert.equal(f.attempts[1], f.attempts[2])
  assert.ok(!JSON.stringify(f.replies).includes(value))
  assert.equal(f.replies.filter((r) => r.text.includes('结束')).length, 2)
})
