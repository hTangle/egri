// Explicit live test. Only random nonces in disposable directories, no approved tools.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pooled } from '../server/runtime/execute.ts'
import { ProcessPool } from '../server/runtime/process-pool.ts'
import { Turn } from '../server/runtime/turn.ts'
import type { NativeAgent } from '../server/runtime/protocol.ts'

const agents = process.argv.slice(2) as NativeAgent[]
assert(agents.length && agents.every((a) => ['claude', 'codex', 'opencode'].includes(a)))
for (const agent of agents) {
  const pool = new ProcessPool()
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'egri-pool-live-')))
  execFileSync('git', ['init', '-q', directory])
  try {
    const marker = randomBytes(5).toString('hex')
    let nativeId: string | undefined, pid: number | undefined
    for (const text of ['记住本轮随机代号 ' + marker + '，仅原样回复代号。', '仅回复上轮的随机代号。']) {
      const start = Date.now()
      let answer = '',
        deltas = 0
      const turn = new Turn(
        {
          native(id) {
            nativeId = id
          },
          event() {},
          save(m) {
            if (m.role === 'agent') answer += m.text
          },
        },
        1000,
      )
      const timer = setTimeout(() => turn.abort(), 90000)
      try {
        const error = await pooled(pool, agent, () => turn.canRecover)(
          agent,
          {
            directory,
            agent,
            nativeId,
            text: '不要调用任何工具，不要读写文件。' + text,
            model: process.env['EGRI_LIVE_' + agent.toUpperCase()],
            schedule: {
              call() {
                return { text: '不可用', error: true }
              },
              receipt() {
                return undefined
              },
            },
          },
          {
            ...turn.output,
            delta(k, t) {
              deltas++
              turn.output.delta(k, t)
            },
          },
          turn.controller.signal,
        )
        console.log(agent, {
          elapsed: Date.now() - start,
          deltas,
          retained: !!pool.idlePid(agent),
          matched: answer.includes(marker),
          error,
        })
        assert(!error && nativeId && answer.includes(marker))
        assert(pool.idlePid(agent))
        if (pid) assert.equal(pool.idlePid(agent), pid)
        pid = pool.idlePid(agent)
      } finally {
        clearTimeout(timer)
        turn.close()
      }
    }
  } catch (e) {
    console.error(agent, e instanceof Error ? e.name : 'failure')
    process.exitCode = 1
  } finally {
    await pool.close()
    rmSync(directory, { recursive: true, force: true })
  }
}
