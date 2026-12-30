// Explicit opt-in only. Each named CLI receives one to three synthetic prompts.
// Only the in-memory topic fixture can grant schedule access. No external messages.
import { execFileSync } from 'node:child_process'
import { setTimeout as wait } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { topicFixture } from './topic-fixture.ts'
import { execute } from '../server/runtime/execute.ts'
import { selectCodex } from '../server/local-codex.ts'
import { nativeAgents, type Schedule } from '../shared.ts'
import { toolName } from '../server/runtime/schedule-tool.ts'
const args = process.argv.slice(2)
const agents = nativeAgents.filter((a) => args.includes(a))
assert.ok(agents.length, '显式指定 claude、codex 或 opencode')
for (const agent of agents) {
  const file =
    agent === 'codex' ? selectCodex(process.env.PATH ?? '', process.env.EGRI_CODEX_BIN).file : agent
  assert.ok(file)
  const f = await topicFixture(async (_, p, out, signal) => {
    if (!p.schedule) {
      assert.equal(p.text, '测试话题')
      out.finish('init', '就绪')
      return
    }
    return execute(file, p, out, signal)
  }, agent)
  const { runtime, directory } = f
  try {
    execFileSync('git', ['init', '-q', directory])
    const model = process.env['EGRI_TEST_' + agent.toUpperCase() + '_MODEL']
    const id = (
      runtime.request({
        op: 'spawn',
        id: 'local',
        directory,
        agent,
        model,
        permission: agent === 'codex' ? 'read-only' : agent === 'opencode' ? 'plan' : 'default',
      }) as { id: string }
    ).id
    assert.equal((await f.request(f.enable(id))).statusCode, 200)
    await f.send(id, '测试话题')
    const rows = () =>
      (runtime.request({ op: 'schedule', action: 'list' }) as { schedules: Schedule[] }).schedules
    const round = async (text: string) => {
      const before = runtime.detail(id).messages.length
      await f.receive(
        f.roots[0].id,
        text + '。只使用 Egri 的定时工具，不使用系统定时、文件或其他工具，简短答复。',
      )
      const deadline = Date.now() + 60000
      while (runtime.detail(id).session.thinking && Date.now() < deadline) {
        const a = runtime.approvals(id)[0]
        if (a) {
          console.log(agent, 'approval:', a.tool.includes(toolName) ? 'schedule' : 'other')
          runtime.request({ op: 'decide', id, request: a.id, allow: false })
        }
        await wait(200)
      }
      const detail = runtime.detail(id)
      const m = detail.messages.slice(before)
      console.log(agent, {
        turn: m.some((v) => v.role === 'error') ? 'failed' : 'returned',
        taskCount: rows().length,
        receipt: m.some((v) => v.scheduleReceipt),
        tools: m.filter((v) => v.step).map((v) => [v.step!.name.includes('schedule'), v.step!.status]),
        time:
          rows()[0]?.timing.cadence === 'cron'
            ? (rows()[0]!.timing as { expression: string }).expression
            : undefined,
      })
      assert.ok(
        !detail.session.thinking && !m.some((v) => v.role === 'error') && m.some((v) => v.scheduleReceipt),
      )
    }
    await round('给我安排一个定期提醒，每个月的第二个周一上午九点十五分，提醒我检查周报')
    assert.equal(rows().length, 1)
    const first = rows()[0]
    assert.equal(first.timing.cadence, 'cron')
    const d = new Date(first.next! + 8 * 3600000)
    assert.ok(
      d.getUTCDay() === 1 &&
        d.getUTCDate() >= 8 &&
        d.getUTCDate() <= 14 &&
        d.getUTCHours() === 9 &&
        d.getUTCMinutes() === 15,
    )
    if (args.includes('--resume')) {
      await round('把刚才的提醒改到每周二和周四的下午三点半')
      assert.equal(rows()[0].id, first.id)
      assert.notEqual(rows()[0].next, first.next)
      await round('取消本对话中刚才修改过的周报提醒')
      assert.equal(rows().length, 0)
    }
  } catch (e) {
    process.exitCode = 1
    console.log(agent, '验证未通过', e instanceof Error ? e.name : 'unknown')
  } finally {
    await f.close()
  }
}
