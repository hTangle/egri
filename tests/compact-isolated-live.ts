// Standalone smoke check. The CLI only sees a disposable home and a
// DeepSeek-only loopback endpoint, never a real project or channel identity.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, realpathSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deviceModel } from './device-model.ts'
import { deviceModelId as model } from '../server/model-id.ts'
import { Turn } from '../server/runtime/turn.ts'
import { execute } from '../server/runtime/execute.ts'

assert.equal(process.env.EGRI_R15_LIVE, 'deepseek-1214')
assert.equal(process.platform, 'linux')
const root = realpathSync(mkdtempSync(join(tmpdir(), 'egri-compact-live-')))
let gateway: Awaited<ReturnType<typeof deviceModel>> | undefined
try {
  const directory = join(root, 'sample')
  mkdirSync(directory)
  const gate = (gateway = await deviceModel(root, 'claude', 7))
  process.env.HOME = join(root, 'isolated')
  process.env.TMPDIR = root
  const tag = 'CHECK-' + randomBytes(5).toString('hex')
  let id: string | undefined
  async function run(text: string, compact = false) {
    let reply = ''
    const turn = new Turn({
      native(value) {
        if (id) assert.equal(value, id)
        id = value
      },
      event() {},
      save(row) {
        if (row.role === 'agent') reply += row.text
      },
    })
    const timer = setTimeout(() => turn.abort('验收超时'), 135000)
    try {
      const error = await execute(
        gate.cli,
        {
          directory,
          agent: 'claude',
          nativeId: id,
          model,
          permission: 'default',
          text,
          ...(compact ? { manualCompact: true as const } : {}),
        },
        {
          ...turn.output,
          ask(_k, _n, _a, reply) {
            reply(false)
            turn.abort('不得使用工具')
          },
        },
        turn.controller.signal,
      )
      assert.ok(!error && !turn.failure, 'CLI 未正常完成本轮')
      assert.ok(id)
      if (compact) assert.equal(turn.compaction?.state, 'completed')
      console.log({
        stage: compact ? 'compact' : 'dialog',
        state: turn.compaction?.state,
        elapsedMs: turn.compaction?.elapsedMs,
        matched: reply.includes(tag),
      })
      return reply
    } finally {
      clearTimeout(timer)
      turn.close()
    }
  }
  assert.ok(
    (await run('仅在本次会话内保留演练代号 ' + tag + '，只回复代号，不调用任何工具。')).includes(tag),
  )
  await run('/compact 保留用户刚才指定的演练代号原文。', true)
  assert.ok((await run('刚才的演练代号是什么？只回复代号，不使用任何工具。')).includes(tag))
  gate.assertUsed()
} finally {
  try {
    await gateway?.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
