// Explicit opt-in. A loopback allowlist enforces DeepSeek 1214 even for helper calls.
// No platform client is initialized. All destinations, credentials and jobs are synthetic.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { type Schedule, scheduleBinding } from '../shared.ts'
import { personalAssistant } from '../server/assistant.ts'
import { FeishuOutbox } from '../server/feishu-outbox.ts'
import { Hub } from '../server/hub.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { PrivateEgri } from '../server/runtime/private.ts'
import { Store, key, profile, secret } from '../server/store.ts'
import { deviceModel } from './device-model.ts'

assert.equal(process.env.EGRI_R15_LIVE, 'deepseek-1214')
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-idle-cli-')))
const store = new Store(':memory:', secret())
const hub = new Hub(store)
const model = 'auto/deepseek-v4.1-flash-1214[1m]'
const limit = AbortSignal.timeout(180000)
let gateway: Awaited<ReturnType<typeof deviceModel>> | undefined
let runtime: Runtime | undefined
async function until(check: () => boolean) {
  while (!check()) await sleep(50, undefined, { signal: limit })
}
try {
  gateway = await deviceModel(dir, 'claude', 3)
  symlinkSync(gateway.cli, join(dir, 'claude'))
  process.env.PATH = dir + ':/usr/bin:/bin'
  process.env.HOME = join(dir, 'isolated')
  process.env.TMPDIR = dir
  const directory = join(dir, 'empty')
  mkdirSync(directory)
  const rt = (runtime = new Runtime(store, { roots: [directory], files: { claude: gateway.cli } }))
  const owner = profile(store.accounts.get('admin')!)
  owner.ids.feishu = 'fixture-owner'
  hub.saveMember(owner, owner)
  hub.outbox = new FeishuOutbox(
    store,
    () => 'fixture',
    () => true,
  )
  hub.native = new PrivateEgri(hub, rt)
  rt.channels = hub.native
  hub.platforms.feishu = 'online'
  const receipts: string[] = []
  hub.send = async (target, body) => {
    assert.equal(target.chat, target.group ? 'fixture-group' : 'fixture-dm')
    receipts.push(body)
  }
  let calls = 0
  hub.personal = async (job, signal, step) => {
    assert.equal(job.botModel, model)
    assert.equal(job.idleOnly, true)
    assert.ok(!job.readAccess && !job.schedule && !job.nativeSkills)
    assert.equal(!!job.group, calls++ === 0)
    return personalAssistant(job, AbortSignal.any([limit, signal]), step)
  }
  const bot = hub.saveBot(owner, {
    id: '',
    name: '隔离助手',
    enabled: true,
    backend: 'personal',
    model,
    users: [],
    skills: [],
    rules: [],
    prompt: '只回答算术结果。',
    defaultGroupRule: {
      activity: 'mention',
      reply: 'chat',
      groupContext: false,
      memory: false,
      participation: 'off',
    },
  })
  hub.platformBots.feishu = bot.id
  await hub.inbound({
    platform: 'feishu',
    group: true,
    mention: true,
    id: key(),
    sender: 'fixture-sender',
    chat: 'fixture-group',
    text: '请计算 31 乘 37，只回答数字。',
  })
  await until(() => receipts.length > 0)
  assert.ok(receipts[0].includes('1147'), '群聊未收到正确结果')
  gateway.assertUsed(1)
  console.log('group OK')

  const dm = hub.create(owner, { bot: bot.id })
  dm.inbox = 'feishu'
  hub.bind(dm, { platform: 'feishu', chat: 'fixture-dm' })
  const privateId = 'private:' + dm.id
  const tasks = () =>
    (rt.request({ op: 'schedule', action: 'list' }) as { schedules: Schedule[] }).schedules
  async function run(id: string, binding: string, text: string) {
    const task = rt.schedules.agent(id, binding, key(), text, 'Asia/Shanghai', () => {})
    assert.ok(!task.call({ action: 'create', text, quote: text, afterMinutes: 60 }).error)
    store.db
      .prepare(
        "UPDATE runtime_schedules SET json=json_set(json,'$.next',?) WHERE json_extract(json,'$.session')=?",
      )
      .run(Date.now() - 1, id)
    await rt.schedules.tick()
    const row = () => tasks().find((t) => t.session === id)!
    if (!id.startsWith('private:')) {
      const { deadline } = rt.detail(id)
      assert.ok(deadline?.idleMs && !Object.hasOwn(deadline, 'limitMs'))
    }
    await until(() => row().status !== 'active')
    assert.equal(row().status, 'completed')
    await rt.schedules.tick()
    assert.equal(row().history.length, 1)
    assert.equal(row().history[0].state, 'done')
  }
  await run(privateId, hub.native.botSchedules.binding(privateId), '请计算 43 乘 19，只回答数字。')
  await until(() => receipts.length === 2)
  assert.ok(receipts[1].includes('817'), '私聊定时任务结果不正确')
  gateway.assertUsed(2)
  console.log('scheduled DM OK')
  const { id } = rt.request({
    op: 'spawn',
    id: 'local',
    agent: 'claude',
    directory,
    model,
    permission: 'default',
  }) as { id: string }
  await run(id, scheduleBinding(rt.detail(id).session), '不要调用工具，只回答 47 乘 23 的结果。')
  assert.ok(rt.detail(id).messages.some((m) => m.role === 'agent' && m.text.includes('1081')))
  gateway.assertUsed(3)
  assert.equal(receipts.length, 2)
  assert.equal(calls, 2)
  assert.equal(hub.outbox.pending().length, 0)
  console.log(
    'scheduled CLI OK',
    store.db
      .prepare('select source, state, model, ended-started ms, output from calls order by started')
      .all(),
  )
} finally {
  await hub.close()
  await runtime?.shutdown()
  store.db.close()
  try {
    await gateway?.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
