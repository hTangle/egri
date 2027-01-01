// Opt-in. Two synthetic questions, real Claude Code, no platform or production data.
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Channel } from '../shared.ts'
import { personalAssistant } from '../server/assistant.ts'
import { validated } from '../server/assistant-actions.ts'
import { Hub } from '../server/hub.ts'
import { Store, key, profile, secret } from '../server/store.ts'

const store = new Store(':memory:', secret())
const hub = new Hub(store)
const replies: { to: Channel; text: string }[] = []
const decisions: (string | undefined)[] = []
const samples = [
  ['你好', 'chat'],
  [
    '我们正在排查支付超时，需要分阶段定位、反复验证并持续跟踪。先列出第一步需要哪些信息，等我补充日志后再一起继续排查。',
    'thread',
  ],
] as const
const deadline = AbortSignal.timeout(90000)
let attempts = 0
hub.readGroup = async () => []
hub.send = async (to, text) => {
  replies.push({ to, text })
}
hub.personal = async (job, signal, progress) => {
  if (++attempts > samples.length || !job.group || deadline.aborted) throw Error('验证范围超限')
  const result = await personalAssistant(
    job,
    AbortSignal.any([signal, deadline, AbortSignal.timeout(40000)]),
    progress,
  )
  decisions.push(validated(result, 'egri_reply')?.replyMode ?? 'chat')
  return result
}
try {
  const owner = profile(store.accounts.get('admin')!)
  hub.platformBots.feishu = hub.saveBot(owner, {
    id: '',
    name: '隔离测试',
    backend: 'personal',
    enabled: true,
    model: process.argv[2],
    users: [],
    prompt: '',
    rules: [],
    skills: [],
  }).id
  for (const [i, [text, expected]] of samples.entries()) {
    const id = key()
    const started = Date.now()
    await hub.inbound({
      text,
      id,
      sender: 'test',
      chat: 'local-only',
      platform: 'feishu',
      group: true,
      mention: true,
    })
    while (!replies[i] && !deadline.aborted) await sleep(40)
    assert.equal(attempts, i + 1)
    assert.equal(replies.length, i + 1)
    assert.equal(decisions[i], expected)
    const reply = replies[i]
    assert.equal(reply.to.chat, 'local-only')
    assert.equal(reply.to[expected === 'thread' ? 'thread' : 'quote'], id)
    assert.ok(reply.text.trim() && !reply.text.includes('replyMode'))
    console.log({
      sample: i + 1,
      decision: decisions[i],
      elapsedMs: Date.now() - started,
      totalCalls: attempts,
    })
  }
} finally {
  await hub.close()
  store.db.close()
}
