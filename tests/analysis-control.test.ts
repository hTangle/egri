import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkEvidence, compareFindings } from '../server/runtime/analysis-evidence.ts'
import { analysisPlan } from '../server/runtime/parallel-analysis.ts'
import { codeProject } from './code-project.ts'
import { privateFixture, until } from './private-dispatch-fixture.ts'
import type { Assistant } from '../server/assistant.ts'

test('核对原文和行号，合并同一主题，保留冲突，拒绝越界路径和错行', async (t) => {
  const p = codeProject()
  t.after(p.dispose)
  const root = p.directory
  mkdirSync(join(root, 'repo-1/source'), { recursive: true })
  writeFileSync(join(root, 'repo-1/source/test.ts'), 'const n=123\nreturn n')
  const answer = '【有风险】重复退款｜发现问题\n[repo-1/source/test.ts:2] 「return n」'
  const second = answer.replace('有风险', '未见风险').replace('发现问题', '没有复现')
  const proof = await checkEvidence(root, answer)
  assert.deepEqual(proof.verified, ['repo-1/test.ts:2'])
  const facts = [
    { name: 'A', answer, proof },
    { name: 'B', answer: second, proof: await checkEvidence(root, second) },
  ]
  assert.match(compareFindings(facts).join(' '), /结论冲突/)
  assert.match(compareFindings(facts).join(' '), /同一处代码判断不同/)
  const elsewhere = second.replace(':2', ':1').replace('return n', 'const n=123')
  const different = compareFindings([
    facts[0],
    { name: 'B', answer: elsewhere, proof: await checkEvidence(root, elsewhere) },
  ]).join(' ')
  assert.match(different, /结论冲突/)
  assert.doesNotMatch(different, /同一处代码判断不同/)
  assert.doesNotMatch(compareFindings([{ ...facts[0], answer: '替换' }, facts[1]]).join(' '), /结论冲突/)
  const bad = await checkEvidence(
    root,
    answer.replace(':2', ':1') + '\n[repo-1/source/../../test.ts:1] 「return n」',
  )
  assert.equal(bad.rejected, 2)
  assert.deepEqual(bad.verified, [])
})

const plan = {
  project: 1,
  task: 'analysis',
  agent: 'claude',
  reason: '两路核验及复核',
  parallel: {
    focus: '退款校验',
    others: [
      { agent: 'codex', focus: '折扣核查' },
      { agent: 'opencode', focus: '复核两处风险', after: ['claude', 'codex'] },
    ],
  },
}
const propose: Assistant = async (job) => {
  await job.readAccess!.dispatch!.call(plan)
  return { answer: '确认分工' }
}
const question = '请在 egri-playground 已提交源码里分析两个风险，再进行复核'
test('复核只能依赖前置分工，等待两项完成后用核验过的本轮结果，原始任务不被改写', async (t) => {
  assert.throws(() =>
    analysisPlan('claude', {
      focus: '分析',
      others: [{ agent: 'codex', focus: '核实', after: ['codex'] }],
    }),
  )
  const tasks: string[] = []
  const finish: Record<string, () => void> = {}
  let context = ''
  const f = await privateFixture(propose, async (_, p, out) => {
    tasks.push(p.agent)
    if (p.agent !== 'opencode')
      await new Promise<void>((resolve) => {
        finish[p.agent] = resolve
      })
    else {
      context = p.reviewWork?.context ?? ''
      assert.equal(p.text, question)
    }
    out.finish('final', '结论-' + p.agent)
  })
  t.after(f.cleanup)
  f.submit('stage', question)
  await until(() => f.cards.length === 1)
  assert.match(f.cards[0].content, /后复核/)
  await f.decide(0)
  await until(() => tasks.length === 2)
  assert.deepEqual(tasks, ['claude', 'codex'])
  const group = f.hub.native!.dispatches.history(f.session)
  for (const item of group) {
    const deadline = f.runtime.detail(item.target).deadline
    assert.equal(!!deadline, item.agent !== 'opencode')
  }
  finish.claude()
  await until(() => f.hub.native!.dispatches.history(f.session).some((r) => r.state === 'done'))
  assert.equal(tasks.length, 2)
  finish.codex()
  await until(() => f.posts.length === 1)
  assert.match(context, /结论-claude/)
  assert.match(context, /结论-codex/)
  assert.match(f.posts[0].text, /3\/3 份可用/)
  assert.match(f.posts[0].text, /综合复核/)
})

test('独立取消和单项重试，依赖失败不发模型请求，旧请求失效且重试不外发', async (t) => {
  const calls: string[] = []
  const f = await privateFixture(propose, async (_, p, out, sig) => {
    calls.push(p.agent)
    if (p.agent === 'claude' && calls.length === 1)
      await new Promise<void>((resolve) => sig.addEventListener('abort', () => resolve(), { once: true }))
    else out.finish('final', '答复-' + p.agent)
  })
  t.after(f.cleanup)
  f.submit('stage', question)
  await until(() => f.cards.length === 1)
  await f.decide(0)
  const items = () => f.hub.native!.dispatches.history(f.session)
  await until(() => calls.length === 2)
  const a = items().find((i) => i.agent === 'claude')!
  const control = (action: 'retry' | 'stop', i = a, source = f.session) =>
    f.hub.native!.dispatches.analysis.control(
      source,
      i.id,
      i.target,
      action,
      new Set(f.runtime.index().sessions.map((s) => s.id)),
    )
  assert.throws(() => control('stop', a, 'other'))
  control('stop')
  await until(() => f.posts.length === 1)
  assert.equal(calls.length, 2)
  assert.match(f.posts[0].text, /1\/3 份可用/)
  control('retry')
  assert.throws(() => control('retry'))
  await until(() => items().filter((i) => i.state === 'done').length === 2)
  const r = items().find((i) => i.agent === 'opencode')!
  assert.equal(r.canRetry, true)
  control('retry', r)
  await until(() => items().every((i) => i.state === 'done'))
  assert.deepEqual(calls, ['claude', 'codex', 'claude', 'opencode'])
  assert.equal(f.posts.length, 1)
  assert.match(f.hub.native!.dispatches.history(f.session, r.id)[0].report!, /3\/3 份可用/)
})

test('重试拒绝已变化的源码快照，既不执行模型也不混合不同版本的结论', async (t) => {
  let revision = 'v1'
  const invoked: string[] = []
  const f = await privateFixture(propose, async (_, p, out) => {
    p.reviewWork!.snapshot!(revision)
    invoked.push(p.agent)
    if (p.agent === 'claude') return '首次分析失败'
    out.finish('final', '分析完成')
  })
  t.after(f.cleanup)
  f.submit('snapshot', question)
  await until(() => f.cards.length === 1)
  await f.decide(0)
  await until(() => f.posts.length === 1)
  const dispatch = f.hub.native!.dispatches
  const current = () => dispatch.history(f.session).find((i) => i.agent === 'claude')!
  const first = current()
  assert.equal(first.canRetry, true)
  revision = 'v2'
  dispatch.analysis.control(
    f.session,
    first.id,
    first.target,
    'retry',
    new Set(f.runtime.index().sessions.map((s) => s.id)),
  )
  await until(() => current().target !== first.target && current().state === 'failed')
  assert.deepEqual(invoked, ['claude', 'codex'])
  assert.equal(f.posts.length, 1)
  assert.deepEqual(current().prior, [first.target])
})
