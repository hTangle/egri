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
  gateway = await deviceModel(dir, 'claude', 3)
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
  const deadline = AbortSignal.timeout(100000)
  let calls = 0
  hub.personalMemory = true
  hub.personal = async (job, signal, progress) => {
    assert.ok(++calls <= 3)
    assert.equal(job.botModel, model)
    if (job.group) assert.doesNotMatch(job.prompt, /PRIVATE_MARKER/)
    else assert.match(job.system!, /egriTask/)
    return personalAssistant(job, AbortSignal.any([signal, deadline]), progress)
  }
  const rule: GroupPolicy = { activity: 'mention', reply: 'auto', groupContext: true, memory: true }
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
  const group = async (text: string) =>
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
        mention: true,
      },
    })
  const simple = await group('19 乘以 43 是多少？只回答数字。')
  assert.ok(simple?.answer?.trim() === '817')
  gateway.assertUsed(1)
  const summary = await group('根据最近的讨论，蓝杉演练确定在哪一天？简短回答。')
  assert.ok(summary?.answer && /周四|星期四/.test(summary.answer))
  assert.doesNotMatch(summary.answer, /PRIVATE_MARKER|egriTask|replyMode|topics/)
  gateway.assertUsed(2)
  console.log('PASS real group answers with and without history references')
  async function web() {
    const s = hub.create(owner, { bot: id })
    hub.post(s, '请算一下 37 加 26，只回答数字。')
    while (store.sessions.get(s.id)?.job) await wait(30, undefined, { signal: deadline })
    const m = store.history(s.id, 1)[0]
    assert.equal(m.role, 'assistant')
    assert.ok(!store.sessions.get(s.id)?.tasks?.length)
    return m.body
  }
  const body = await web()
  assert.ok(body.trim() === '63')
  gateway.assertUsed(3)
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
  gateway.assertUsed(3)
  console.log('PASS two offline replays, no tasks created, three real requests')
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
