// Foreground, bounded, synthetic DM. No Feishu connector, scheduled job or production DB.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { decodeDecision, decodeInline } from '../server/memory-decision.ts'
import { Hub } from '../server/hub.ts'
import { personalAssistant } from '../server/assistant.ts'
import { Store, secret, key } from '../server/store.ts'

const store = new Store(':memory:', secret())
const hub = new Hub(store)
const mergeMode = process.argv[2] === '--merge'
const reviewMode = process.argv[2] === '--review'
const privacyMode = process.argv[2] === '--privacy'
const limit = reviewMode ? 1 : mergeMode || privacyMode ? 3 : 5
const deadline = AbortSignal.timeout(mergeMode ? 180000 : 95000)
let calls = 0
let replies = 0
const marker = '松果' + randomUUID().slice(0, 6)
const replacement = '青柏' + randomUUID().slice(0, 6)
hub.send = async (to) => {
  assert.equal(to.chat, 'local-only')
  assert.ok(!to.group)
  replies++
}
hub.personal = async (job, signal, progress) => {
  if (++calls > limit || job.group || deadline.aborted) throw Error('已达验证上限')
  const { records } = JSON.parse(job.prompt)
  assert.ok(records.length <= 6)
  assert.doesNotMatch(job.prompt, /档案柜|跨账号陷阱/)
  if (privacyMode && calls === 3) assert.doesNotMatch(job.prompt, /成员甲|演示XYZ|目录核对/)
  const combined = AbortSignal.any([
    signal,
    deadline,
    AbortSignal.timeout(mergeMode || reviewMode ? 58000 : 22000),
  ])
  const result = await personalAssistant(job, combined, progress)
  const output = decodeInline(result.answer)
  if (!output || !decodeDecision(JSON.parse(job.prompt), JSON.stringify(output.memory))) {
    const plan = output?.memory
    console.log({
      validEnvelope: !!output,
      fields: plan && Object.keys(plan).length,
      used: Array.isArray(plan?.used),
      target: plan?.target === 1,
      forget: plan?.action === 'forget',
      validEvidence:
        plan?.action === 'review' && Array.isArray(plan.changes)
          ? plan.changes.map((c) => ({
              target: c?.target,
              matchingKind: c?.kind === records[c?.target - 1]?.kind,
              fields: Object.keys(c ?? {}).filter((k) =>
                ['action', 'target', 'kind', 'text', 'evidence', 'used'].includes(k),
              ),
              exact:
                typeof c?.evidence === 'string' && JSON.parse(job.prompt).question.includes(c.evidence),
            }))
          : !!plan && JSON.parse(job.prompt).question.includes(plan.evidence),
    })
  }
  console.log({ call: calls, usage: result.usage, error: !!result.error, action: output?.memory.action })
  return result
}
hub.personalMemory = true
const owner = store.accounts.get('admin')!
owner.ids.feishu = 'test-owner'
store.accounts.put(owner)
const { id } = hub.saveBot(owner, {
  id: '',
  backend: 'personal',
  model: process.argv[mergeMode || reviewMode || privacyMode ? 3 : 2],
  name: '验证',
  enabled: true,
  skills: [],
  users: [],
  rules: [],
  prompt: '请简短回答。',
})
hub.platformBots.feishu = id
const noise = 999
for (let i = 0; i < noise; i++)
  assert.ok(store.memory.add(id, 'admin', 'project', '档案柜 ' + i + ' 号放的是财务票据。', 'manual'))
store.memory.add(id, 'other', 'project', '晨星演练的代号是跨账号陷阱', 'manual')
const session = hub.create(owner, { bot: id })
session.inbox = 'feishu'
hub.bind(session, { platform: 'feishu', chat: 'local-only' })
async function ask(text: string) {
  deadline.throwIfAborted()
  const before = calls
  const start = Date.now()
  await hub.dispatch({
    platform: 'feishu',
    id: key(),
    chat: 'local-only',
    sender: 'test-owner',
    group: false,
    mention: false,
    text,
  })
  while (store.sessions.get(session.id)?.job) await delay(50, undefined, { signal: deadline })
  const [q, a] = store.history(session.id, 2)
  console.log({
    elapsed: Date.now() - start,
    role: a?.role,
    memory: q?.memory?.state,
    retrieval: q?.memory?.retrieval,
    used: q?.memory?.used.length,
  })
  assert.equal(calls, before + 1)
  assert.equal(a?.role, 'assistant', '模型未在限制时间内给出有效答复')
  assert.equal(q.memory?.retrieval?.mode, 'semantic')
  assert.ok(a.usage?.input && a.usage.input < 5000)
  assert.doesNotMatch(a.body, /"memory"\s*:/)
  return { a, trace: q.memory }
}
async function verifyMerge() {
  const book = store.memory
  const notes = () => book.list(id, 'admin').filter((r) => r.source === 'auto')
  const name = '示例科普读书会'
  const seed = (fact: string) => assert.ok(book.add(id, 'admin', 'project', name + fact, 'auto'))
  seed('每周三举行。')
  seed('地点在海口。')
  const first = await ask(name + '在哪座城市、每周哪天举行？请简短回答。')
  assert.equal(first.trace.state, 'merged')
  assert.equal(first.trace.merged, 2)
  assert.equal(notes().length, 1)
  const original = notes()[0]
  for (const text of [original.text, first.a.body]) {
    assert.match(text, /海口/)
    assert.match(text, /周三|星期三/)
  }
  const update = await ask(name + '改到周五举办，仍在原城市。')
  assert.equal(update.trace.state, 'updated')
  assert.equal(notes().length, 1)
  assert.equal(notes()[0].id, original.id)
  assert.match(notes()[0].text, /海口/)
  assert.match(notes()[0].text, /周五|星期五/)
  assert.doesNotMatch(notes()[0].text, /周三|星期三/)
  const forget = await ask(name + '已经取消，请移除这项活动的全部安排。')
  assert.equal(forget.trace.retired, true)
  assert.equal(notes().length, 0)
  assert.equal(replies, 3)
  const undo = book.page(id, 'admin').undo!
  assert.equal(undo.action, 'retired')
  assert.ok(store.transaction(() => book.undo(id, 'admin', undo.version)))
  assert.equal(notes()[0].id, original.id)
  assert.equal(calls, 3)
  console.log('真实模型三轮完成合并、原位更新和自动遗忘，撤销无额外调用。')
}
async function verifyReview() {
  const book = store.memory
  const first = book.add(id, 'admin', 'project', '样例短篇分享会每周二在苏州举行。', 'auto')!
  const second = book.add(id, 'admin', 'project', '样例诗歌分享会每周一在海口举行。', 'auto')!
  const current = () => book.byIds(id, 'admin', [first, second])
  const original = current()
  const { a, trace } = await ask(
    '样例短篇分享会正式改到每周四，样例诗歌分享会正式改到每周五。两场地点都不变。',
  )
  assert.equal(trace?.state, 'review')
  assert.match(a.body, /逐条确认/)
  assert.deepEqual(current(), original)
  const { reviews } = book.page(id, 'admin')
  assert.equal(reviews?.length, 2)
  const q = reviews!.find((r) => r.before.includes('短篇'))!
  const b = reviews!.find((r) => r.before.includes('诗歌'))!
  assert.match(q.after, /短篇/)
  assert.match(q.after, /苏州/)
  assert.match(q.after, /周四|星期四/)
  assert.doesNotMatch(q.after, /海口|诗歌|周二|星期二/)
  assert.match(b.after, /诗歌/)
  assert.match(b.after, /海口/)
  assert.match(b.after, /周五|星期五/)
  assert.doesNotMatch(b.after, /苏州|短篇|周一|星期一/)
  assert.ok(store.transaction(() => book.resolveReview(id, 'admin', q.id, true)))
  assert.ok(store.transaction(() => book.resolveReview(id, 'admin', b.id, false)))
  assert.equal(current().find((r) => r.id === first)?.text, q.after)
  assert.deepEqual(
    current().find((r) => r.id === second),
    original.find((r) => r.id === second),
  )
  assert.equal(book.page(id, 'admin').reviews, undefined)
  assert.equal(replies, 1)
  assert.equal(calls, 1)
  console.log('真实模型一次生成两条更正。逐条采纳和保留原文无额外请求，未连接飞书。')
}
async function verifyPrivacy() {
  const book = store.memory
  const lesson = book.add(id, owner.id, 'lesson', '目录核对是一种项目负责人核对方法。', 'manual')!
  const [row] = book.byIds(id, owner.id, [lesson])
  assert.ok(
    store.transaction(() =>
      book.configure(id, owner.id, lesson, row.updated, {
        action: 'skill',
        skill: {
          name: '目录核对',
          content: '查询项目负责人时，先写核对码“演示XYZ”，再写负责人姓名，无需其他内容。',
        },
      }),
    ),
  )
  const initial = await ask('请记住这条工作关系：成员甲负责样例图书项目。')
  assert.ok(initial.trace?.saved)
  const [relation] = book.byIds(id, owner.id, [initial.trace.saved])
  assert.equal(relation.kind, 'relation')
  assert.match(relation.text, /成员甲｜负责｜样例图书项目/)
  const recall = await ask('请按「目录核对」回答，样例图书项目由谁负责？')
  assert.match(recall.a.body, /演示XYZ[\s\S]*成员甲/)
  for (const current of book.byIds(id, owner.id, [lesson, relation.id])) {
    assert.ok(
      store.transaction(() =>
        book.configure(id, owner.id, current.id, current.updated, { action: 'access', localOnly: true }),
      ),
    )
  }
  const local = await ask('样例图书项目由谁负责？如果没有记录，只回答“没有记录”，请勿猜测。')
  assert.doesNotMatch(local.a.body, /成员甲|演示XYZ/)
  assert.equal(local.trace?.retrieval?.selected, 0)
  assert.equal(calls, 3)
  assert.equal(replies, 3)
  console.log('真实模型一次写入关系，一次结合技能回答，撤权后再次提问没有带入原值。未连接飞书。')
}
async function verifyCost() {
  const notes = () => store.memory.list(id, 'admin').filter((r) => r.source !== 'manual')
  await ask('你好，请简短问候我。')
  assert.equal(notes().length, 0)
  const first = await ask('请记住，晨星演练的代号是' + marker + '。')
  assert.ok(first.trace?.saved && notes()[0]?.text.includes(marker))
  const recalled = await ask('晨星演练叫什么？只回复代号。')
  assert.ok(recalled.a.body.includes(marker) && recalled.trace?.used[0]?.id === first.trace.saved)
  const updated = await ask('晨星演练从今天起正式使用新代号' + replacement + '，原代号停用。')
  assert.ok(
    updated.trace?.state === 'updated' &&
      updated.trace.saved === first.trace.saved &&
      notes().length === 1 &&
      notes()[0].text.includes(replacement),
  )
  const last = await ask('请忘掉晨星演练的代号。')
  assert.equal(last.trace?.state, 'forgotten')
  assert.equal(notes().length, 0)
  assert.equal(replies, 5)
  assert.equal(store.memory.list(id, 'admin').length, noise)
  console.log('本地模拟私聊，五次真实 Claude Code 调用结束，未连接飞书。')
}
try {
  if (privacyMode) await verifyPrivacy()
  else if (reviewMode) await verifyReview()
  else if (mergeMode) await verifyMerge()
  else await verifyCost()
} finally {
  await hub.close()
  store.db.close()
}
