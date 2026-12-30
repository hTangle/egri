// Opt-in only. The fixture uses an in-memory transport and a fresh SQLite DB.
// Nothing is posted to the MR or to a messaging platform.
import assert from 'node:assert/strict'
import { reviewUrl } from '../server/code/merge-request.ts'
import { personalAssistant } from '../server/assistant.ts'
import { deviceModelId as model } from '../server/model-id.ts'
import { reviewLinks, reviewPin } from '../server/code/merge-request.ts'
import { execute } from '../server/runtime/execute.ts'
import type { NativeAgent } from '../server/runtime/protocol.ts'
import type { Task } from '../server/runtime/private-dispatch.ts'
import type { deviceModel } from './device-model.ts'
import { checkReport, privateFixture, until } from './private-dispatch-fixture.ts'

export async function liveMr(
  url: string,
  files: Record<NativeAgent, string>,
  gateways: Awaited<ReturnType<typeof deviceModel>>[],
) {
  const [mr] = reviewLinks(url)
  assert.ok(mr && url === reviewUrl(mr))
  assert.equal(model, 'auto/deepseek-v4.1-flash-1214')
  const start = Date.now()
  const agents = new Set<string>(['claude'])
  let pin: ReturnType<typeof reviewPin> | undefined,
    dispatch = 0
  const log = (stage: string, fields: object) =>
    console.log(stage, JSON.stringify({ ms: Date.now() - start, ...fields }))
  const f = await privateFixture(
    async (job, signal, progress) => {
      assert.equal(job.botModel, model)
      assert.equal(job.readAccess?.question, url)
      assert.equal(job.readAccess?.dispatchOnly, true)
      const input = JSON.parse(job.prompt)
      assert.equal(input.question, url)
      assert.equal(input.changes.length, 1)
      assert.equal(++dispatch, 1)
      const action = job.readAccess!.dispatch!
      const select = action.call.bind(action)
      action.call = async (args) => {
        try {
          const response = await select(args)
          log('PLAN', { selected: action.selected?.() })
          return response
        } catch (cause) {
          log('INVALID', {
            reason: cause instanceof Error ? cause.name : 'invalid',
            issues: (cause as { issues?: { code: string; path: unknown[] }[] }).issues?.map((i) => [
              i.code,
              i.path,
            ]),
          })
          throw cause
        }
      }
      const res = await personalAssistant(job, signal, progress)
      log('ROUTE', {
        files: input.changes[0].totalFiles,
        input: res.usage?.input,
        output: res.usage?.output,
        cached: res.usage?.cacheRead,
      })
      return res
    },
    async (file, p, out, signal) => {
      assert.equal(p.permission, 'read-only')
      assert.ok(pin)
      assert.deepEqual(p.reviewMrs, [pin])
      assert.equal(p.text, url)
      assert.equal(p.model, p.agent === 'opencode' ? 'gateway/' + model : model)
      agents.add(p.agent)
      const worker = { agent: p.agent, focus: p.reviewWork?.focus, dependent: !!p.reviewWork?.context }
      log('START', worker)
      const error = await execute(file, p, out, signal)
      log('END', { ...worker, failed: !!error })
      return error
    },
    model,
    files,
    model,
  )
  try {
    const read = f.hub.readMergeRequest
    f.hub.readMergeRequest = async (target, signal, summaryOnly) => {
      assert.deepEqual(target, mr)
      assert.equal(summaryOnly, true)
      const info = await read(target, signal, true)
      pin = reviewPin(target, info)
      if (process.env.EGRI_EXPECT_MR)
        assert.equal([pin.version, pin.base, pin.head].join('/'), process.env.EGRI_EXPECT_MR)
      log('PIN', {
        repo: pin.repo,
        number: pin.number,
        version: pin.version,
        head: pin.head.slice(0, 12),
        base: pin.base.slice(0, 12),
      })
      return info
    }
    const tasks = () =>
      f.store.db
        .prepare('SELECT json FROM runtime_private_tasks')
        .all()
        .map((r) => JSON.parse(String(r.json)) as Task)
    f.submit('bare-mr', url)
    await until(() => !!f.cards.length || !!f.texts.length, 165000)
    if (!f.cards.length)
      log('NO_CARD', { unselected: f.texts[0]?.includes('未选定'), tasks: tasks().length })
    assert.equal(f.cards.length, 1)
    assert.ok(f.cards[0].content.includes(url))
    const [task] = tasks()
    assert.equal(task.task, 'review')
    assert.ok(pin && !task.session)
    assert.equal((await f.decide(0)).toast.type, 'success')
    await until(
      () => f.posts.length > 0 || (f.texts.length > 1 && tasks().every((r) => !!r.result)),
      4 * 3600_000,
    )
    await until(() => !f.hub.outbox?.pending().length)
    const records = tasks()
    const usage = f.store.db
      .prepare(
        'SELECT scope,agent,model,state,started-? AS offsetMs,ended-started AS elapsedMs,input,output,cached,written FROM calls ORDER BY started',
      )
      .all(start)
    log('USAGE', { usage })
    for (const row of records) {
      const item = f.hub.native!.dispatches.history(f.session, row.id)[0]
      const detail = item && f.runtime.detail(item.target)
      log('RESULT', {
        agent: row.agent,
        result: row.result,
        proof: row.batch?.proof?.verified.length,
        rejected: row.batch?.proof?.rejected,
        decision: row.batch?.decision,
        after: row.batch?.after,
        followup: row.batch?.followup,
        skipped: row.batch?.skippedReview,
        tools: detail?.reviewMetrics?.tools,
        repeated: detail?.reviewMetrics?.repeated,
        ...(process.env.EGRI_REVIEW_DETAILS === '1' ? { report: item?.answer } : {}),
        conclusion: item?.answer?.split('\n')[0].slice(0, 200),
      })
    }
    assert.equal(dispatch, 1)
    assert.equal(f.cards.length, 1)
    const parts = task.batch || records.length > 1 ? checkReport(f) : f.posts.length
    assert.ok(records.every((r) => r.result === 'done' && r.final && !r.batch?.skippedReview))
    const initial = records.filter((r) => !r.batch?.followup)
    const following = records.filter((r) => r.batch?.followup)
    const chosen = new Set(
      initial.flatMap((r) => (r.batch?.decision?.reviewer ? [r.batch.decision.reviewer] : [])),
    )
    assert.deepEqual(new Set(following.map((r) => r.agent)), chosen)
    assert.equal(following.length, chosen.size)
    for (const r of following) {
      assert.ok(initial.every((i) => i.finishedAt! <= r.created && i.batch?.revision === r.batch?.revision))
      assert.ok(!r.batch?.decision && r.batch?.after?.every((a) => a !== r.agent))
    }
    assert.doesNotMatch(f.posts[0].text, /【复核-[a-f0-9]/)
    for (const [i, agent] of ['claude', 'codex', 'opencode'].entries())
      if (agents.has(agent)) gateways[i].assertUsed()
    log('PASS', { parts, workers: records.length })
  } finally {
    await f.cleanup()
  }
}
