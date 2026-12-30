import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { privateFixture, until } from './private-dispatch-fixture.ts'
import { analysisPlan, analysisSummary } from '../server/runtime/parallel-analysis.ts'
import { assignmentOptions } from '../server/runtime/private-assignment.ts'
import { ReviewBundle, isolatedReview } from '../server/runtime/review.ts'
import { Turn } from '../server/runtime/turn.ts'
import { codeProject } from './code-project.ts'
import type { Assistant } from '../server/assistant.ts'

const parallel = { focus: '核对退款上限', others: [{ agent: 'codex' as const, focus: '核对并发退款' }] }
const request = '请对 egri-playground 做并行只读分析'
const proposal = { agent: 'claude', task: 'analysis', project: 1, reason: '独立核对两项风险', parallel }
const propose: Assistant = async (job) => {
  await job.readAccess!.dispatch!.call(proposal)
  return { answer: '待确认' }
}
test('多 Agent 只读计划必须分别匹配可用能力、分工、合法输入，写入提案不允许并行', async (t) => {
  const { choice } = assignmentOptions(['claude', 'codex'])
  assert.ok(choice.parse(proposal))
  assert.throws(() => analysisPlan('codex', parallel))
  assert.throws(() => analysisPlan('claude', { ...parallel, focus: '核对并发退款' }))
  for (const invalid of [
    { ...parallel, focus: 'token=sample' },
    { ...parallel, others: [{ agent: 'opencode', focus: '不可用' }] },
    { ...parallel, others: [{ ...parallel.others[0], permission: 'full-access' }] },
    { ...parallel, others: [] },
  ])
    assert.throws(() => choice.parse({ ...proposal, parallel: invalid }))
  const f = await privateFixture(
    async (job) => {
      await job.readAccess!.dispatch!.call({ ...proposal, task: 'fix' })
      return { answer: '未执行' }
    },
    async () => assert.fail('不能启动'),
  )
  t.after(f.cleanup)
  f.submit('fix', '请修复 egri-playground')
  await until(() => !!f.texts.length)
  assert.equal(f.cards.length, 0)
  assert.equal(f.runtime.index().sessions.length, 0)
})
test('同一张卡批准只读并行分工，拒绝冒用和重复授权，乱序完成后只发一份可追溯汇总', async (t) => {
  const done = new Map<string, () => void>()
  let decisions = 0
  const f = await privateFixture(
    async (...args) => {
      decisions++
      return propose(...args)
    },
    async (_file, p, out, signal) => {
      assert.equal(p.permission, 'read-only')
      assert.equal(p.text, request)
      assert.ok(p.reviewWork?.sourceOnly && p.reviewWork.bundle)
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true })
        done.set(p.agent, resolve)
      })
      out.finish('result', '没有超额退款\n' + p.reviewWork.focus + ' · refund.ts:12')
    },
  )
  t.after(f.cleanup)
  f.submit('analysis', request)
  await until(() => !!f.cards.length)
  assert.match(f.cards[0].content, /核对退款上限/)
  assert.match(f.cards[0].content, /核对并发退款/)
  assert.equal((await f.decide(0, 'allow', 'guest')).toast.type, 'warning')
  assert.equal(done.size, 0)
  const approvals = await Promise.all([f.decide(0), f.decide(0)])
  assert.deepEqual(approvals.map((a) => a.toast.type).sort(), ['success', 'warning'])
  await until(() => done.size === 2)
  done.get('codex')!()
  await wait(40)
  assert.equal(f.posts.length, 0)
  done.get('claude')!()
  await until(() => f.posts.length === 1)
  assert.equal(decisions, 1)
  assert.match(f.posts[0].text, /2\/2 份可用/)
  assert.equal(f.posts[0].text.split('没有超额退款').length, 2)
  const rows = f.hub.native!.dispatches.history(f.session)
  assert.equal(rows.length, 2)
  assert.ok(rows[0].batch && rows[0].batch === rows[1].batch)
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM calls').get()!.n, 3)
  assert.equal(f.hub.native!.dispatches.history('unrelated', rows[0].id).length, 0)
  await f.restart()
  await wait(50)
  assert.equal(f.posts.length, 1)
})
test('同一份已提交源码投影给不同 Agent，执行后移除，忽略工作区变化', async (t) => {
  const p = codeProject()
  t.after(p.dispose)
  const bundle = new ReviewBundle()
  t.after(() => bundle.close())
  const dirs = new Set<string>()
  for (const agent of ['codex', 'claude'] as const) {
    const turn = new Turn({ native() {}, event() {}, save() {} })
    const result = await isolatedReview(
      async (_file, prompt, out) => {
        dirs.add(prompt.directory)
        const file = join(prompt.directory, 'repo-1/source', p.path)
        assert.match(readFileSync(file, 'utf8'), new RegExp(p.marker))
        assert.match(prompt.text, /核对退款上限/)
        out.step('read', { name: 'Read', status: 'completed' })
        out.finish('done', '结果')
      },
      agent,
      {
        agent,
        directory: p.directory,
        permission: 'read-only',
        privateTask: true,
        text: request,
        reviewWork: { bundle, focus: parallel.focus, sourceOnly: true, guard() {} },
      },
      turn.output,
      new AbortController().signal,
    )
    assert.equal(result, undefined)
    assert.ok(![...dirs].some((dir) => existsSync(dir)))
    p.put(p.path, 'changed-' + agent)
    p.commit()
  }
  assert.equal(dirs.size, 2)
})
test('单项失败、过期及不安全答复不伪装成成功，摘要保留分歧', async (t) => {
  const f = await privateFixture(propose, async (_file, p, out) => {
    if (p.agent === 'codex') return '单项失败'
    out.finish('done', 'password=synthetic')
  })
  t.after(f.cleanup)
  f.submit('no', request)
  await until(() => !!f.cards.length)
  await f.decide(0, 'reject')
  assert.equal(f.runtime.index().sessions.length, 0)
  f.submit('partial', request)
  await until(() => f.cards.length === 2)
  await f.decide(1)
  await until(() => f.posts.length === 1)
  assert.match(f.posts[0].text, /0\/2 份可用/)
  assert.doesNotMatch(f.posts[0].text, /synthetic/)
  assert.match(
    analysisSummary([
      { agent: 'claude', focus: '边界', answer: '有风险' },
      { agent: 'codex', focus: '并发', answer: '未发现风险' },
    ]),
    /有风险[\s\S]*未发现风险/,
  )
})

test('所有读取都失败时不能把模型返回的文字标记为成功', async (t) => {
  const p = codeProject()
  t.after(p.dispose)
  const turn = new Turn({ native() {}, event() {}, save() {} })
  const error = await isolatedReview(
    async (_file, _p, out) => {
      out.step('failed', { name: 'Bash', status: 'failed' })
      out.finish('text', '无法读取')
    },
    'codex',
    {
      agent: 'codex',
      directory: p.directory,
      permission: 'read-only',
      privateTask: true,
      text: request,
      reviewWork: { sourceOnly: true, guard() {} },
    },
    turn.output,
    new AbortController().signal,
  )
  assert.match(error!, /未收到成功/)
})

test('等待并行结果时撤销授权会停止所有未结束任务，丢弃先前结果且不重发', async (t) => {
  let started = 0
  let stopped = 0
  const f = await privateFixture(propose, async (_, p, out, signal) => {
    started++
    if (p.agent === 'claude') {
      out.finish('completed', '不应发出')
      return
    }
    await new Promise<void>((resolve) =>
      signal.addEventListener(
        'abort',
        () => {
          stopped++
          resolve()
        },
        { once: true },
      ),
    )
  })
  t.after(f.cleanup)
  f.submit('revoked', request)
  await until(() => !!f.cards.length)
  await f.decide(0)
  await until(
    () => started === 2 && f.hub.native!.dispatches.history(f.session).some((r) => r.state === 'done'),
  )
  f.hub.native!.dispatches.revoke(f.session)
  await until(() => stopped === 1)
  assert.equal(f.posts.length, 0)
  assert.equal((await f.decide(0)).toast.type, 'warning')
})

test('剩余额度不足时整组不启动，不能先消耗第一份配额', async (t) => {
  let starts = 0
  const f = await privateFixture(propose, async () => {
    starts++
  })
  t.after(f.cleanup)
  f.store.ledger.configure('dev', { ...f.store.ledger.budget('dev'), daily: 1 })
  f.submit('cost', request)
  await until(() => !!f.cards.length)
  await f.decide(0)
  await until(() => f.texts.some((v) => v.includes('额度不足')))
  assert.equal(starts, 0)
  assert.equal(f.runtime.index().sessions.length, 0)
})

test('重启后保留已完成分工，未完成项标记中断，只返回一次部分结果', async (t) => {
  let runs = 0
  const f = await privateFixture(propose, async (_, p, out, signal) => {
    runs++
    if (p.agent === 'claude') {
      out.finish('completed', '可回看的结论')
      return
    }
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
  })
  t.after(f.cleanup)
  f.submit('restart', request)
  await until(() => !!f.cards.length)
  await f.decide(0)
  await until(
    () => runs === 2 && f.hub.native!.dispatches.history(f.session).some((r) => r.state === 'done'),
  )
  const after = await f.restart()
  await until(() => f.posts.length > 0)
  assert.match(f.posts[0].text, /1\/2 份可用/)
  assert.match(f.posts[0].text, /可回看的结论/)
  assert.match(f.posts[0].text, /中断/)
  assert.equal(after.hub.native!.dispatches.history(f.session).length, 2)
  await f.restart()
  assert.equal(f.posts.length, 1)
  assert.equal(runs, 2)
})

test('多个 Agent 的报告经真实汇总和私聊富文本发送后，代码与表格不串段', async (t) => {
  const f = await privateFixture(propose, async (_file, p, out) => {
    out.finish(
      'result',
      p.agent === 'claude'
        ? '```ts\n' + '    refund()\n\n'.repeat(90) + '```'
        : '| 类型 | 处理 |\n| --- | --- |\n' + '| 退款 | **复核** |\n'.repeat(80),
    )
  })
  t.after(f.cleanup)
  f.submit('analysis', request)
  await until(() => !!f.cards.length)
  await f.decide(0)
  await until(() => !!f.posts.length)
  const text = f.posts[0].text
  assert.match(text, /```ts\n    refund\(\)\n\n    refund\(\)[\s\S]*\n```\n\n…（完整结果见工作台）/)
  assert.match(text, /\| 类型 \| 处理 \|\n\| [-]+ \| [-]+ \|\n\| 退款 \| \*\*复核\*\* \|/)
  assert.equal(text.match(/完整结果见工作台/g)?.length, 2)
})
