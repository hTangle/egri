// Opt-in. Synthetic group input, no platform adapter, listener or persistent task.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { personalAssistant } from '../server/assistant.ts'
import { Hub } from '../server/hub.ts'
import { Store, secret, key } from '../server/store.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { appFor } from '../server/app.ts'
import { discuss } from '../server/group-topics.ts'
import type { GroupPolicy } from '../shared.ts'
import { deviceModel } from './device-model.ts'

const dir = mkdtempSync(join(tmpdir(), 'egri-aux-live-'))
const store = new Store(':memory:', secret())
const hub = new Hub(store)
const owner = store.accounts.get('admin')!
const model = 'auto/deepseek-v4.1-flash-1214[1m]'
let gateway: Awaited<ReturnType<typeof deviceModel>> | undefined
let app: ReturnType<typeof appFor> | undefined
try {
  let requests = 0
  gateway = await deviceModel(dir, 'claude', 25, 50000, () => {
    requests++
  })
  symlinkSync(gateway.cli, join(dir, 'claude'))
  process.env.PATH = dir + ':/usr/bin:/bin'
  process.env.HOME = join(dir, 'isolated')
  process.env.TMPDIR = dir
  const runtime = new Runtime(store, {
    roots: [dir],
    files: {},
    run: async () => {
      throw Error('No execution')
    },
  })
  app = appFor(hub, { runtime })
  const deadline = AbortSignal.timeout(210000)
  let calls = 0
  hub.personalMemory = true
  hub.personal = async (job, signal, progress) => {
    assert.ok(++calls <= 13)
    assert.equal(job.botModel, model)
    if (job.group) assert.doesNotMatch(job.prompt, /PRIVATE_MARKER/)
    else assert.match(job.system!, /egriTask/)
    const before = requests
    const result = await personalAssistant(job, AbortSignal.any([signal, deadline]), progress)
    console.log(
      'turn',
      calls,
      'requests',
      requests - before,
      'actions',
      Object.keys(result.assistantCalls ?? {}),
      'failure',
      result.failure ?? !!result.error,
    )
    if (!result.error && result.answer)
      assert.doesNotMatch(result.answer, /egriTask|local:egri_|replyMode|PRIVATE_MARKER/)
    return result
  }
  const rule: GroupPolicy = {
    activity: 'mention',
    participation: 'low',
    reply: 'auto',
    groupContext: true,
    memory: true,
  }
  const { id } = hub.saveBot(owner, {
    id: '',
    name: 'local',
    prompt: '',
    users: [],
    skills: [],
    rules: [],
    backend: 'personal',
    enabled: true,
    model,
    defaultGroupRule: rule,
  })
  const bot = store.bots.get(id)!
  store.memory.add(id, owner.id, 'project', 'PRIVATE_MARKER', 'manual')
  hub.readGroup = async () => [{ speaker: '成员1', text: '蓝杉演练已确定在周四举行。' }]
  const group = async (text: string, mention = true) =>
    discuss({
      hub,
      bot,
      rule,
      signal: deadline,
      valid: () => true,
      e: {
        id: key(),
        text,
        platform: 'feishu',
        chat: 'synthetic',
        sender: 'fixture',
        group: true,
        mention,
      },
    })
  const simple = await group('19 乘以 43 是多少？只回答数字。')
  assert.ok(simple?.answer?.trim() === '817')
  gateway.assertUsed(1)
  const summary = await group('根据最近的讨论，蓝杉演练确定在哪一天？简短回答。')
  assert.ok(summary?.answer && /周四|星期四/.test(summary.answer))
  assert.doesNotMatch(summary.answer, /PRIVATE_MARKER|egriTask|replyMode|topics/)
  assert.match(summary.answer, /出处/)
  const follow = await group(
    '大家能不能帮忙排查一下持续超时？涉及前后端，接下来会分多轮补充日志，请先给两条简短排查建议。',
    false,
  )
  assert.ok(follow?.answer)
  assert.equal(follow.replyMode, 'thread')
  assert.equal(await group('好的，知道啦。', false), undefined)
  const note = await group('团队已决定蓝杉演练改到周五，请记下这项决定。')
  assert.ok(note?.answer)
  assert.match(
    JSON.stringify(
      await store.notebook.recall(id, {
        chat: 'synthetic',
        platform: 'feishu',
        group: true,
        mention: true,
        sender: 'fixture',
        id: key(),
        text: '',
      }),
    ),
    /周五|星期五/,
  )
  console.log('PASS real group answers with and without history references')
  async function web(text = '请算一下 37 加 26，只回答数字。', s = hub.create(owner, { bot: id })) {
    hub.post(hub.get(owner, s.id), text)
    while (store.sessions.get(s.id)?.job) await wait(30, undefined, { signal: deadline })
    const m = store.history(s.id, 1)[0]
    assert.equal(m.role, 'assistant')
    return m.body
  }
  const before = requests
  const body = await web()
  assert.ok(body.trim() === '63')
  assert.equal(requests - before, 1)
  await web('请记住，我出差首选山茶821酒店。')
  assert.match(JSON.stringify(store.memory.list(id, owner.id)), /山茶821/)
  assert.match(await web('我出差首选哪家酒店？只答酒店名称。'), /山茶821/)
  await web('我出差首选的酒店改成青杉507酒店，请更新原来的记忆。')
  const updated = store.memory.list(id, owner.id)
  assert.match(JSON.stringify(updated), /青杉507/)
  assert.doesNotMatch(JSON.stringify(updated), /山茶821/)
  const s = hub.create(owner, { bot: id })
  await web('请帮我持续跟踪蓝杉演练的准备进度，加入我的待办，只跟踪。', s)
  assert.equal(store.sessions.get(s.id)?.tasks?.length, 1)
  assert.match(await web('查看一下我的待办进度。', s), /蓝杉/)
  assert.match(await web('请忘掉我出差的酒店偏好。'), /移除/)
  const config = hub.create(owner, { bot: id })
  const raw = await web('你当前实际选用的模型是什么？', config)
  assert.ok(!raw.includes(model) && hub.view(owner, config.id).messages.at(-1)!.body.includes(model))
  assert.equal(calls, 13)
  gateway.assertUsed(requests)
  console.log('PASS web consultation with memory and task tracking')
  // Break only the optional fields of real answers. Forbid any retry.
  hub.personal = async () => ({
    answer: JSON.stringify({ answer: summary.answer, topics: 'bad', replyMode: null }),
  })
  assert.ok((await group('哪一天？'))?.answer === summary.answer)
  hub.personal = async () => ({
    answer: JSON.stringify({ answer: body, egriTask: { ref: 'bad' }, memory: { action: 'add' } }),
  })
  assert.ok((await web()) === body)
  assert.equal(store.memory.list(id, owner.id).length, 1)
  assert.equal(store.work.all().length, 0)
  gateway.assertUsed(requests)
  console.log(
    'PASS two offline replays, no execution. DeepSeek 1214',
    requests,
    'requests for',
    calls,
    'turns',
  )
} finally {
  try {
    if (app) await app.close()
    else await hub.close()
  } finally {
    store.db.close()
    try {
      await gateway?.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}
