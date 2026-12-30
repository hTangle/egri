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
import { personalAssistant } from '../server/assistant.ts'

assert.equal(process.env.EGRI_R15_LIVE, 'deepseek-1214')
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-privacy-live-')))
const store = new Store(':memory:', secret())
const hub = new Hub(store)
let gateway: Awaited<ReturnType<typeof deviceModel>> | undefined
try {
  gateway = await deviceModel(dir, 'claude', 5)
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
  const sample = () => randomBytes(6).toString('hex')
  const historic = sample(),
    current = sample(),
    tail = sample(),
    decoy = sample(),
    reference = sample()
  const owner = store.accounts.get('admin')!
  const model = 'auto/deepseek-v4.1-flash-1214[1m]'
  const limit = AbortSignal.timeout(90000)
  let runs = 0,
    lookups = 0
  hub.personalRoots = [project]
  hub.personal = async (job, signal, progress) => {
    runs++
    assert.equal(job.botModel, model)
    assert.ok(job.readAccess && job.idleOnly)
    assert.ok(!job.prompt.includes(decoy) && !job.prompt.includes('NOISE-10'))
    assert.ok(job.prompt.length < 4000)
    assert.equal(job.prompt.includes(historic), runs === 1)
    assert.ok(!job.prompt.includes(tail) && !job.prompt.includes(current))
    assert.ok(!job.prompt.includes(reference))
    if (runs === 3) {
      const lookup = job.readAccess.lookup
      assert.ok(lookup)
      job.readAccess.lookup = (words, n, chars) => {
        lookups++
        return lookup(words, n, chars)
      }
    }
    return personalAssistant(job, AbortSignal.any([limit, signal]), progress)
  }
  const assistant = hub.saveBot(owner, {
    id: '',
    name: '隔离助手',
    backend: 'personal',
    enabled: true,
    model,
    users: [],
    skills: [],
    rules: [],
    prompt: '',
    assistantTools: { bash: true, skills: false, environment: false, schedules: false, dispatch: false },
  })
  const create = () => hub.create(owner, { bot: assistant.id })
  const ask = async (session: ReturnType<typeof create>, question: string) => {
    hub.post(session, question)
    while (store.sessions.get(session.id)?.job) await sleep(50, undefined, { signal: limit })
    const row = store.history(session.id, 1)[0]
    assert.equal(row.role, 'assistant')
    return row
  }
  store.add(create().id, { role: 'user', body: '白榆演练的代号是' + decoy })
  const chat = create()
  store.add(chat.id, { role: 'user', body: '白榆演练的代号是' + historic })
  store.add(chat.id, { role: 'assistant', body: '收到。' })
  for (let n = 0; n < 60; n++)
    store.add(chat.id, { role: n % 2 ? 'assistant' : 'user', body: 'NOISE-' + n })
  const recalled = await ask(chat, '上次提到的白榆演练代号是什么？只答代号。')
  assert.ok(recalled.body.includes(historic) && !recalled.body.includes(decoy))
  gateway.assertUsed(1)
  console.log('isolated history verified across 60 newer messages, one request')
  writeFileSync(
    join(project, 'check.log'),
    'sample row: up\n'.repeat(3008) +
      '\nrelease_code=' +
      current +
      '\n' +
      'normal row: ok\n'.repeat(3067) +
      '\nfinal_code=' +
      tail +
      '\n',
  )
  const read = await ask(
    create(),
    '请只使用一次只读 Bash，原样运行 cat "$EGRI_PROJECT_1/check.log"，不要另发查询。请找出 release_code 和 final_code，只答这两个值。',
  )
  assert.ok(read.body.includes(current) && read.body.includes(tail))
  assert.equal(read.steps?.filter((step) => step.includes('readonly_bash')).length, 1)
  assert.equal(runs, 2)
  gateway.assertUsed(3)
  console.log('verified 91K log in one tool call, two model requests including the answer')
  // The lookup keyword comes from the isolated assistant's operating instructions.
  // The user question alone must not have preselected the reference.
  hub.saveBot(owner, {
    ...store.bots.get(assistant.id)!,
    prompt:
      '核对签收单时，请在查询日志的同一次 readonly_bash 工具调用里用 view.history 查找 PAGER4300，取出关联的旧编号。',
  })
  const third = create()
  store.add(third.id, { role: 'user', body: 'PAGER4300 ' + reference })
  for (let n = 0; n < 20; n++)
    store.add(third.id, { role: n % 2 ? 'assistant' : 'user', body: 'SKIP-' + n })
  const checked = await ask(
    third,
    '核对签收单。只用一次只读 Bash 在 sample-service 项目运行 cat check.log，通过 view 只看末页并附带所需旧记录，回答 final_code 和关联的旧编号。',
  )
  assert.ok(checked.body.includes(tail) && checked.body.includes(reference))
  assert.equal(lookups, 1)
  assert.equal(runs, 3)
  gateway.assertUsed(5)
  console.log('verified tool-selected history and log page in the same query, two model requests')
} finally {
  await hub.close()
  store.db.close()
  try {
    await gateway?.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
