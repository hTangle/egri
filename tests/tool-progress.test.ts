import { ChildProcess } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { toolProgress, watchTool } from '../server/tool-progress.ts'
import { executionDeadline } from '../server/execution-deadline.ts'
import { runQuery } from '../server/assistant-query.ts'

const minute = 60000
test('命令和发起任务独立续时，持续输出跨过半小时，心跳、空白、相同状态不续时', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const events: string[] = []
  const turn = executionDeadline('idleOnly', () => events.push('turn'))
  const child = Object.assign(new ChildProcess(), { stdout: new PassThrough(), stderr: new PassThrough() })
  toolProgress.run(turn.progress, () => watchTool(child, () => events.push('tool'), 18))
  const other = executionDeadline('idleOnly', () => events.push('other'))
  t.mock.timers.tick(29 * minute)
  child.stdout.write('first result')
  t.mock.timers.tick(29 * minute)
  child.stderr.write('Receiving objects: 50%')
  t.mock.timers.tick(29 * minute)
  child.stderr.write('Receiving objects: 50%')
  child.stdout.write(' \n')
  child.stdout.write('heartbeat')
  child.stderr.write('retrying')
  t.mock.timers.tick(minute - 1)
  assert.deepEqual(events, ['other'])
  t.mock.timers.tick(1)
  assert.deepEqual(events.sort(), ['other', 'tool', 'turn'])
  child.emit('close')
  turn.stop()
  other.stop()
})

test('工具完成即释放计时，用户取消无需等到无进展上限', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const child = new ChildProcess()
  watchTool(child, () => assert.fail('timer leaked'))
  child.emit('close')
  t.mock.timers.tick(31 * minute)
  const cancel = new AbortController()
  const query = runQuery('/bin/sleep', ['5'], cancel.signal)
  cancel.abort()
  await assert.rejects(query, { name: 'AbortError' })
})
