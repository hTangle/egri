// Opt-in real model check. No IM credentials, no task starts, no automatic retries.
import assert from 'node:assert/strict'
import { personalAssistant } from '../server/assistant.ts'
import { privateFixture, until } from './private-dispatch-fixture.ts'

const model = process.env.EGRI_TEST_MODEL
assert.ok(model && /^auto\/deepseek-v4\.1-flash-1214(?:\[1m\])?$/.test(model))
const examples = [
  ['fix', 'egri-playground 里购物车满 100 减 10，刚好 100 块的时候没减，帮我修一下。'],
  ['feature', '帮我给 egri-playground 加个运费功能，按优惠后的金额算，满 99 包邮，不到 99 收 8 元。'],
  ['review', '帮我 Code Review 一下 egri-playground 里 shop 还没提交的退款改动，看看有没有多退钱的风险。'],
  [
    'review',
    'egri-playground 里 shop 新改的对账功能涉及客户数据。只审一下这次的 diff，别把代码留在开发工具的会话历史里。',
  ],
  [
    'review',
    '帮我 Code Review 一下 egri-playground 里外包同学改的支付逻辑。只看本次改动，别跑代码，也别加载第三方插件。',
  ],
] as const

const f = await privateFixture(
  async (job, signal, progress) => {
    assert.equal(job.botModel, model)
    assert.doesNotMatch(job.prompt, /等待你在本私聊确认/)
    return personalAssistant(job, signal, progress)
  },
  async () => assert.fail('仅核对提案，不能启动任务'),
  model,
  undefined,
  'auto/deepseek-v4.1-flash-1214',
)
try {
  for (const [index, [intent, question]] of examples.entries()) {
    f.submit(String(index), question)
    await until(() => f.cards.length > index, 65000)
    const row = f.store.db
      .prepare("SELECT json FROM runtime_private_tasks WHERE json_extract(json,'$.result') IS NULL")
      .get()
    assert.ok(row)
    const { agent, recommended, task, session } = JSON.parse(String(row.json))
    assert.equal(recommended, agent)
    assert.equal(task, intent)
    assert.equal(session, undefined)
    assert.ok(f.cards[index].content.includes(question))
    assert.match(f.cards[index].content, /助手建议 [^·]+ · [^"]+/)
    assert.equal((f.cards[index].content.match(/换为 /g) ?? []).length, 2)
    const steps = f.store.history(f.session, 1)[0].steps ?? []
    assert.deepEqual(
      steps.filter((s) => s.startsWith('调用 Skill')),
      ['调用 Skill · local:egri_dispatch'],
    )
    assert.equal((await f.decide(index, 'reject')).toast.type, 'success')
    await until(() => !f.hub.outbox?.pending().length)
    console.log(intent, agent)
  }
  assert.equal(f.runtime.index().sessions.length, 0)
} finally {
  await f.cleanup()
}
