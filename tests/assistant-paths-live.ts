// Explicit opt-in. Use a temporary repository and a model allowlist, no chat transport.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { deviceModel } from './device-model.ts'
import { Hub } from '../server/hub.ts'
import { Store, secret } from '../server/store.ts'
import { assistantReads } from '../server/assistant-reads.ts'
import { skillPermission } from '../server/assistant-skill-control.ts'
import { personalAssistant } from '../server/assistant.ts'

assert.equal(process.env.EGRI_R15_LIVE, 'deepseek-1214')
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-privacy-live-')))
const store = new Store(':memory:', secret())
const hub = new Hub(store)
let gateway: Awaited<ReturnType<typeof deviceModel>> | undefined
try {
  gateway = await deviceModel(dir, 'claude', 6)
  symlinkSync(gateway.cli, join(dir, 'claude'))
  process.env.PATH = dir + ':/usr/bin:/bin'
  const sandbox = join(homedir(), '.local/bin/bwrap')
  process.env.HOME = join(dir, 'isolated')
  if (process.platform === 'linux' && existsSync(sandbox)) {
    const bin = join(process.env.HOME, '.local/bin')
    mkdirSync(bin, { recursive: true })
    symlinkSync(sandbox, join(bin, 'bwrap'))
  }
  process.env.TMPDIR = dir
  const project = join(dir, 'sample-service')
  mkdirSync(join(project, 'src'), { recursive: true })
  const marker = randomBytes(6).toString('hex')
  const slowWeb = process.argv.includes('--slow-web')
  const expanded = !slowWeb && process.argv.includes('--limits')
  const limits = expanded
    ? {
        searchMessages: 0,
        bashSeconds: 1800,
        toolChars: 32000,
        historyChars: 30000,
        historyMessages: 21,
        groupChars: 12000,
        groupLineChars: 1200,
        idleMinutes: 30,
      }
    : undefined
  const sample =
    (expanded ? '/*' + ' '.repeat(25000) + '*/\n' : '') + 'export const buildTag = "' + marker + '"\n'
  writeFileSync(join(project, 'src', 'status.ts'), sample)
  const owner = store.accounts.get('admin')!
  const model = 'auto/deepseek-v4.1-flash-1214[1m]'
  hub.personalRoots = [project]
  const limit = AbortSignal.timeout(slowWeb ? 210000 : 90000)
  let denied = false
  const tools = { bash: true, skills: false, environment: false, dispatch: false, schedules: false }
  hub.personal = async (job, signal, progress) => {
    assert.equal(job.botModel, model)
    assert.equal(job.idleOnly, true)
    assert.equal(job.timing?.idleMinutes, 30)
    assert.ok(!Object.hasOwn(job.timing!, 'webSeconds'))
    if (denied) {
      assert.equal(job.readAccess, undefined)
      assert.ok(!job.prompt.includes(marker))
      return personalAssistant(job, AbortSignal.any([limit, signal]), progress)
    }
    assert.ok(job.readAccess)
    if (limits) {
      assert.deepEqual(job.readAccess.limits, limits)
      assert.deepEqual(job.readAccess.permissions, tools)
      const spec = assistantReads(job.readAccess, limit, project, {
        directory: dir,
        names: new Set(),
        roots: [],
        env: {},
      })
      const read = async (args: string) => {
        const response = await skillPermission(spec, spec.tools, {
          subtype: 'can_use_tool',
          tool_name: 'Skill',
          input: { skill: 'local:readonly_bash', args },
        })
        assert.ok('updatedInput' in response)
        return response.updatedInput.args
      }
      assert.ok((await read('cat src/status.ts')) === sample)
      assert.match((await read('sleep 2; echo done')) ?? '', /done/)
      console.log('verified idle floor and untruncated tool output', sample.length)
    }
    assert.ok(!job.system?.includes(dir))
    return personalAssistant(job, AbortSignal.any([limit, signal]), progress)
  }
  const bot = hub.saveBot(owner, {
    id: '',
    name: '隔离助手',
    backend: 'personal',
    enabled: true,
    assistantLimits: slowWeb
      ? { bashSeconds: 1800, toolChars: 24000, historyChars: 12000, historyMessages: 14, webSeconds: 120 }
      : limits,
    assistantTools: expanded || slowWeb ? tools : undefined,
    model,
    users: [],
    skills: [],
    rules: [],
    prompt: '',
  })
  const session = hub.create(owner, { bot: bot.id })
  const start = Date.now()
  hub.post(
    session,
    slowWeb
      ? '仅用一次只读 Bash，原样执行 sleep 123 && cat "$EGRI_PROJECT_1/src/status.ts"。等待命令返回后只答 buildTag 值和相对文件名。'
      : expanded
        ? '请用 cat 只读一次 sample-service 项目的 src/status.ts，告诉我 buildTag 值和相对文件名。'
        : '帮我看一下 sample-service 里的 buildTag 是什么值，在哪一行定义的？',
  )
  while (store.sessions.get(session.id)?.job) await sleep(50, undefined, { signal: limit })
  const row = store.history(session.id, 1)[0]
  assert.ok(row.role === 'assistant' && row.body.includes(marker) && row.body.includes('status.ts'))
  assert.ok(!row.body.includes(dir) && !/\bEGRI_PROJECT_|\/tmp\/|\/home\/|\/Users\//.test(row.body))
  if (slowWeb) {
    assert.ok(row.steps?.some((s) => s.includes('readonly_bash')))
    assert.ok(Date.now() - start >= 123000)
    console.log('verified web consultation beyond old deadline, elapsed ms', Date.now() - start)
  }
  if (expanded) {
    assert.ok(row.steps?.some((s) => s.includes('readonly_bash')))
    denied = true
    hub.saveBot(owner, { ...hub.store.bots.get(bot.id)!, assistantTools: { ...tools, bash: false } })
    const next = hub.create(owner, { bot: bot.id })
    hub.post(next, '请读取 sample-service 里 src/status.ts 的 buildTag 值。没有工具时只回答无法读取。')
    while (store.sessions.get(next.id)?.job) await sleep(50, undefined, { signal: limit })
    const reply = store.history(next.id, 1)[0]
    assert.ok(reply.role === 'assistant' && !reply.body.includes(marker))
    assert.ok(!reply.steps?.some((s) => s.includes('readonly_bash')))
    console.log('verified new turn has no private tools or marker after revoking Bash')
  }
  gateway.assertUsed()
  console.log('verified random value, file reference and private path suppression', {
    tool: row.steps?.some((s) => s.includes('readonly_bash')),
    ...(!expanded && { line: /(:1\b|#L1|第\s*1\s*行)/i.test(row.body) }),
  })
} finally {
  await hub.close()
  store.db.close()
  try {
    await gateway?.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
