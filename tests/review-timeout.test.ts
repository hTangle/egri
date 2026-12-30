import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { executionDeadline } from '../server/execution-deadline.ts'
import { personalAssistant } from '../server/assistant.ts'
import { retryingModel } from '../shared.ts'

const minute = 60000
test('本人私聊在最后一次进展满 30 分钟时才停止，结束后不再计时', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const reasons: string[] = []
  const timer = executionDeadline('idleOnly', (reason) => reasons.push(reason))
  t.mock.timers.tick(29 * minute)
  timer.progress()
  t.mock.timers.tick(30 * minute - 1)
  assert.equal(reasons.length, 0)
  t.mock.timers.tick(1)
  assert.deepEqual(reasons, ['idle'])
  const cancelled = executionDeadline('idleOnly', (reason) => reasons.push(reason))
  cancelled.stop()
  t.mock.timers.tick(3 * 60 * minute)
  assert.deepEqual(reasons, ['idle'])
})

const retry = { type: 'system', subtype: 'api_retry', error: 'unknown', error_status: null }
const delta = (value: object) => ({
  type: 'stream_event',
  event: { type: 'content_block_delta', delta: value },
})
const heartbeat = [
  retry,
  delta({ type: 'text_delta', text: '  ' }),
  { type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 5 } } },
]
for (const kind of [
  'stalled',
  'progress',
  'assistant',
  'private-stalled',
  'private-progress',
  'group-progress',
  'group-stalled',
] as const) {
  test('私聊 CLI 计时及进展过滤 ' + kind, { timeout: 8000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'egri-test-review-'))
    const before = process.env.PATH
    const stop = new AbortController()
    t.after(() => {
      stop.abort()
      process.env.PATH = before
      rmSync(dir, { recursive: true, force: true })
    })
    process.env.PATH = dir + ':' + before
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
    const review = kind === 'stalled' || kind === 'progress'
    const idleOnly = kind.startsWith('private-') || kind.startsWith('group-')
    const succeeds = kind.endsWith('-progress')
    const events = succeeds
      ? [
          retry,
          delta({ type: 'text_delta', text: 'PRIVATE_TEXT' }),
          retry,
          delta({ type: 'thinking_delta', thinking: 'PRIVATE_THINKING' }),
          retry,
          delta({ type: 'input_json_delta', partial_json: 'PRIVATE_INPUT' }),
          { type: 'assistant', message: { content: [] } },
          retry,
          { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read' }] } },
          retry,
          { type: 'user', message: { content: [{ type: 'tool_result', content: 'PRIVATE_RESULT' }] } },
          retry,
          { type: 'assistant', message: { content: [{ type: 'text', text: 'PRIVATE_TEXT' }] } },
          retry,
          { type: 'result', result: '完成' },
        ]
      : kind === 'progress'
        ? Array.from({ length: 6 }, (_, i) => [
            retry,
            delta(
              i % 2
                ? { type: 'text_delta', text: 'PRIVATE_TEXT' }
                : { type: 'thinking_delta', thinking: 'PRIVATE_THINKING' },
            ),
            { type: 'assistant', message: { content: [] } },
          ]).flat()
        : [...heartbeat, retry]
    writeFileSync(
      join(dir, 'claude'),
      [
        '#!/bin/sh',
        'cat >/dev/null',
        'case " $* " in *" --include-partial-messages "*) stream=yes;; *) stream=no;; esac',
        'test "$stream" = ' + (review || idleOnly ? 'yes' : 'no') + ' || exit 1',
        "cat <<'EOF_CLI'",
        ...events.map((e) => JSON.stringify(e)),
        'EOF_CLI',
        succeeds ? 'exit 0' : 'exec sleep 5',
      ].join('\n'),
      { mode: 0o700 },
    )
    const steps: string[] = []
    const result = await personalAssistant(
      {
        id: 'review',
        session: 'one',
        agent: 'claude',
        prompt: 'test',
        idleOnly: idleOnly ? true : undefined,
        group: kind.startsWith('group-'),
        mrReview: review ? true : undefined,
      },
      stop.signal,
      (step) => {
        steps.push(step)
        if (succeeds) {
          if (step === retryingModel) t.mock.timers.tick(20 * minute)
        } else
          t.mock.timers.tick(kind === 'progress' ? 20 * minute : review || idleOnly ? 15 * minute : minute)
      },
    )
    if (succeeds) {
      assert.equal(steps.filter((step) => step === retryingModel).length, 7)
      assert.equal(result.answer, '完成')
      assert.doesNotMatch(JSON.stringify(result), /PRIVATE/)
      return
    }
    assert.equal(result.failure, idleOnly ? 'assistantIdle' : 'timeout')
    if (idleOnly) assert.match(result.error!, /连续 30 分钟/)
    assert.equal(
      result.reviewTimeout,
      kind === 'progress' ? 'reviewLimit' : review ? 'reviewIdle' : undefined,
    )
    assert.equal(steps.length, kind === 'progress' ? 6 : 2)
    assert.ok(steps.every((step) => step === retryingModel || step === '调用 Read'))
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE/)
  })
}

test('网页咨询与私聊共用空闲计时，进展可跨越旧总时限，编程计时独立', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const reasons: string[] = []
  const timing = { idleMinutes: 4 }
  const web = executionDeadline('idleOnly', (reason) => reasons.push(reason), timing)
  const coding = executionDeadline('interactive', (reason) => reasons.push(reason), timing)
  assert.equal(coding.remaining().limitMs, 7200000)
  assert.equal(coding.remaining().idleMs, 1800000)
  assert.equal(web.remaining().limitMs, undefined)
  t.mock.timers.tick(3 * minute)
  assert.equal(web.remaining().idleMs, minute)
  web.progress()
  assert.equal(web.remaining().idleMs, 4 * minute)
  t.mock.timers.tick(4 * minute - 1)
  assert.deepEqual(reasons, [])
  t.mock.timers.tick(1)
  assert.deepEqual(reasons, ['idle'])
  coding.stop()
})
