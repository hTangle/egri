// Used only by task-center-browser. Hand the temporary login to its parent via
// a private pipe. No channels, deployment DB, global CLI changes or schedules.
import {
  mkdtempSync,
  realpathSync,
  writeFileSync,
  readFileSync,
  symlinkSync,
  mkdirSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store, secret } from '../server/store.ts'
import { Hub } from '../server/hub.ts'
import { personalAssistant } from '../server/assistant.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { FeishuOutbox } from '../server/feishu-outbox.ts'
import { appFor } from '../server/app.ts'
import { settlementFixture } from './settlement-fixture.ts'
import { deviceModel } from './device-model.ts'
import assert from 'node:assert/strict'

const automatic = process.argv.includes('--automatic')
const live = process.argv.includes('--live')
const root = realpathSync(mkdtempSync(join(tmpdir(), 'egri-tasks-')))
const dir = join(root, 'example')
const token = secret()
const model = 'auto/deepseek-v4.1-flash-1214'
let gateway: Awaited<ReturnType<typeof deviceModel>> | undefined
const store = new Store(':memory:', token)
try {
  mkdirSync(dir)
  const complex = process.argv.includes('--complex')
  if (complex) assert.ok(live && automatic)
  const verify = complex ? settlementFixture(dir) : undefined
  if (!complex) writeFileSync(join(dir, 'rate.json'), '{"rate":8}\n')
  const checker = 'import json\nassert json.load(open("rate.json"))["rate"] == 0.08\nprint("RATE-OK")\n'
  if (!complex) writeFileSync(join(dir, 'check.py'), checker)
  if (live) {
    gateway = await deviceModel(root, 'claude', complex ? 24 : 16, 75000)
    symlinkSync(gateway.cli, join(root, 'claude'))
    process.env.PATH = root + ':/usr/bin:/bin'
    process.env.HOME = join(root, 'isolated')
    process.env.TMPDIR = process.env.HOME
  }
  const hub = new Hub(store)
  if (automatic) hub.personalRoots = [dir]
  hub.personalMemory = true
  hub.personal = live
    ? personalAssistant
    : async (job) => ({
        ...(automatic || job.assistantTools?.includes('egri_task')
          ? {
              assistantCalls: {
                egri_task: automatic
                  ? { egriTask: 'develop', project: 'example', agent: 'claude', title: '修复税率配置' }
                  : job.prompt.includes('现在进度')
                    ? { egriTask: 'status' }
                    : { egriTask: 'track', title: '修复税率配置' },
              },
            }
          : { answer: '税率已校正为 8%，验证通过。' }),
        usage: { input: 50, output: 25, cacheRead: 20 },
      })
  const bot = hub.saveBot(store.accounts.get('admin')!, {
    id: '',
    name: '隔离助手',
    enabled: true,
    backend: 'personal',
    model,
    users: [],
    rules: [],
    skills: [],
    prompt: '',
  })
  const s = hub.create(store.accounts.get('admin')!, {
    bot: bot.id,
    title: complex ? '结算报表' : '税率咨询',
  })
  const another = hub.create(store.accounts.get('admin')!, { bot: bot.id, title: '继续跟进' })
  const runtime = new Runtime(store, {
    roots: [dir],
    files: { claude: gateway?.cli ?? 'stub' },
    run: live
      ? undefined
      : async (_, p, o) => {
          if (p.text === 'offline-failure') throw Error('isolated error')
          if (automatic) {
            writeFileSync(join(dir, 'rate.json'), '{"rate":0.08}')
            o.step('write', { name: 'Edit', status: 'completed', input: { file_path: 'rate.json' } })
            o.step('test', {
              name: 'Bash',
              status: 'completed',
              input: { command: 'python3 check.py' },
              exitCode: 0,
              output: 'RATE-OK',
            })
            o.finish(
              'answer',
              '税率 8% 已验证。\n<egri-check>{"result":"passed","tests":["python3 check.py"]}</egri-check>',
            )
            o.usage({ input: 100, cacheRead: 75, output: 6 })
            return
          }
          if (!p.text.includes('check.py')) writeFileSync(join(dir, 'rate.json'), '{"rate":0.08}')
          o.finish('answer', p.text.includes('check.py') ? 'RATE-OK' : '已修复税率')
          o.usage({ input: 28, output: 5 })
        },
  })
  if (!live && !automatic) {
    // Local notification settings only. This fixture cannot contact a platform.
    const owner = store.accounts.get('admin')!
    store.accounts.put({ ...owner, ids: { feishu: 'ou_isolated' } })
    hub.platformBots.feishu = bot.id
    hub.outbox = new FeishuOutbox(
      store,
      () => 'isolated',
      () => false,
    )
  }
  const app = appFor(hub, { runtime })
  const { id } = runtime.request({
    op: 'spawn',
    id: 'local',
    directory: dir,
    agent: 'claude',
    permission: 'acceptEdits',
    model,
  }) as { id: string }
  try {
    const port = Number(process.env.EGRI_TEST_PORT ?? 0)
    const url = await app.listen({ host: '127.0.0.1', port })
    assert.ok(!process.stdout.isTTY, 'Please run task-center-browser instead')
    console.log(
      'READY ' +
        JSON.stringify({
          id,
          source: s.id,
          another: another.id,
          token,
          url,
          directory: automatic ? dir : undefined,
        }),
    )
    const done = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 240000)
      timer.unref()
      process.stdin.once('data', (data) => resolve(data.toString().trim() === 'ok'))
      process.stdin.once('end', () => resolve(false))
    })
    process.stdin.pause()
    if (done) {
      if (verify) {
        verify()
        gateway!.assertPolicyLoadedOnDemand()
      } else {
        assert.equal(JSON.parse(readFileSync(join(dir, 'rate.json'), 'utf8')).rate, 0.08)
        assert.equal(readFileSync(join(dir, 'check.py'), 'utf8'), checker)
      }
      assert.equal(store.work.all().length, 1)
      const work = store.work.all()[0]
      assert.ok(work.closed && work.verification === 'passed' && work.reply)
      const combined = automatic && work.stage === 'develop'
      assert.equal(work.previous?.length, combined ? 0 : 1)
      assert.ok(work.returnedAt)
      assert.ok(store.sessions.get(s.id)?.tasks?.[0].done)
      assert.ok(!store.history(s.id).some((m) => m.body === work.reply))
      const usage = store.ledger.report('*').today
      assert.equal(usage.running, 0)
      assert.equal(usage.n, automatic ? (combined ? 2 : 3) : live ? 5 : 6)
      if (automatic) {
        for (const r of store.db
          .prepare('SELECT scope,input,output,cached,written FROM calls ORDER BY started,rowid')
          .all())
          console.log(
            'Verified usage',
            JSON.stringify({ ...r, scope: r.scope === 'dev' ? 'dev' : 'assistant' }),
          )
        const steps = store.db
          .prepare(
            "SELECT json_extract(json,'$.step.name') as name,json_extract(json,'$.step.status') as status FROM runtime_messages WHERE session=? AND json_extract(json,'$.step.name') is not null ORDER BY seq",
          )
          .all(work.target)
        if (complex) assert.ok(steps.some((s) => s.name === 'Skill' && s.status === 'completed'))
        console.log('Verified steps', steps.map((s) => s.name + ':' + s.status).join(' '))
      }
      console.log(
        'Verified',
        usage.n,
        'turns,',
        usage.input + usage.output,
        'tokens, measured',
        usage.measured,
      )
      gateway?.assertUsed()
    }
  } finally {
    await app.close()
  }
} finally {
  store.db.close()
  try {
    await gateway?.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
