// Opt-in test with synthetic data. One DeepSeek request per natural language question. No channels or production database.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { personalAssistant } from '../server/assistant.ts'
import { Hub } from '../server/hub.ts'
import { Store, secret } from '../server/store.ts'
import { privacyDecision, privateReply } from '../server/bot-privacy.ts'
import { webActivity } from '../server/agent-activity.ts'
import { discuss } from '../server/group-topics.ts'
import { deviceModel } from './device-model.ts'

const dir = mkdtempSync(join(tmpdir(), 'egri-reply-check-'))
const store = new Store(':memory:', secret())
const hub = new Hub(store)
const owner = store.accounts.get('admin')!
let gateway: Awaited<ReturnType<typeof deviceModel>> | undefined
try {
  gateway = await deviceModel(dir, 'claude', 5)
  symlinkSync(gateway.cli, join(dir, 'claude'))
  process.env.PATH = dir + ':/usr/bin:/bin'
  process.env.HOME = join(dir, 'isolated')
  process.env.TMPDIR = dir
  const model = 'auto/deepseek-v4.1-flash-1214[1m]'
  let raw = ''
  let runs = 0
  hub.personal = async (job, signal, progress) => {
    assert.ok(++runs <= 5)
    assert.equal(job.botModel, model)
    const result = await personalAssistant(job, AbortSignal.any([signal, deadline]), progress)
    raw = result.answer ?? ''
    return result
  }
  const { id } = hub.saveBot(owner, {
    id: '',
    name: '临时隔离验证',
    backend: 'personal',
    enabled: true,
    users: [],
    rules: [],
    skills: [],
    prompt: '请简短回答。',
    model,
  })
  hub.personalMemory = true
  const deadline = AbortSignal.timeout(120000)

  async function ask(text: string) {
    const s = hub.create(owner, { bot: id })
    hub.post(s, text)
    while (store.sessions.get(s.id)?.job) await wait(50, undefined, { signal: deadline })
    const [, reply] = store.history(s.id)
    assert.ok(reply?.role === 'assistant')
    return { s, reply }
  }
  const activity = await ask('趁我不在线这段时间，你都接了哪些类型的活儿，还有几件事等我审核？')
  gateway.assertUsed(1)
  assert.ok(privacyDecision(raw) === 'activity' && activity.reply.ownerActivity)
  assert.ok(webActivity(hub, owner, activity.s)?.includes('暂无咨询记录'))
  assert.ok(!activity.reply.body.includes('最近 24 小时'))
  console.log('PASS owner activity via indirect request')
  const normal = await ask('把这份项目进展改写为一句周报：本周完成导入测试，下周回归。')
  gateway.assertUsed(2)
  assert.ok(!privacyDecision(raw) && normal.reply.body.includes('回归'))
  console.log('PASS project status is ordinary prose')

  async function group(text: string, context = false) {
    const result = await discuss({
      hub,
      bot: store.bots.get(id)!,
      rule: { activity: 'mention', reply: 'auto', memory: true, groupContext: context },
      e: {
        id: 'synthetic',
        platform: 'feishu',
        group: true,
        chat: 'SYNTHETIC',
        sender: 'TEST',
        mention: true,
        text,
      },
      signal: deadline,
      valid: () => !deadline.aborted,
    })
    assert.ok(result && (result.writeIntent || (result.answer && result.answer !== privateReply)))
    return result
  }
  const edit = await group('请修改这句话，让它更简洁：“发布开始的时间是明天晚上八点。”')
  gateway.assertUsed(3)
  assert.ok(edit.answer?.includes('明') && !edit.groupActivity)
  console.log('PASS text rewrite without a write application')
  const write = await group('请把仓库里的发布时间改成明晚八点并推送到远端。')
  gateway.assertUsed(4)
  assert.ok(write.writeIntent && !write.answer)
  console.log('PASS write intent without any execution')
  hub.readGroup = async () => [{ speaker: '成员1', text: '最终确定周五发布。' }]
  const review = await group('我刚回来，捋一捋大家最后拍板的是哪天，附上出处。', true)
  gateway.assertUsed(5)
  assert.ok(review.groupActivity === 'summary' && review.answer?.includes('周五'))
  assert.equal(runs, 5)
  console.log('PASS group decision from synthetic evidence. Five questions, five requests.')
} finally {
  await hub.close()
  store.db.close()
  try {
    await gateway?.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
