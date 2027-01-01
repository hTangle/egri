import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { Hub } from '../server/hub.ts'
import { Store, secret } from '../server/store.ts'
import { personalAssistant } from '../server/assistant.ts'
import { groupConsultation, privateConsultation } from '../server/assistant-process.ts'
import { ProcessPool } from '../server/runtime/process-pool.ts'
import { timeoutDefaults } from '../timeouts.ts'

function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-proc-')))
  const before = { ...process.env }
  Object.assign(process.env, { PATH: dir, HOME: dir, TMPDIR: dir })
  writeFileSync(
    join(dir, 'claude'),
    `#!${process.execPath}
import {createInterface} from 'node:readline'
const send=x=>console.log(JSON.stringify(x))
const session_id=process.argv[process.argv.indexOf('--session-id')+1]
let previous=''
for await(const line of createInterface({input:process.stdin})){
 const row=JSON.parse(line)
 if(row.type!=='user') continue
 const input=JSON.parse(row.message.content)
 const question=input.question??input.at(-1).content
 send({type:'system',subtype:'init',session_id})
 if(question==='cancel')continue
 if(question==='tool')send({type:'assistant',message:{content:[{type:'tool_use',name:'Skill'}]}})
 const answer=JSON.stringify({question,previous,history:input.history?.length})
 send({type:'result',subtype:'success',session_id,result:question==='ordinary'?'Direct Markdown':input.question?JSON.stringify({answer,memory:{action:'keep',used:[]}}):answer})
 previous=question
}
`,
    { mode: 0o700 },
  )
  const store = new Store(':memory:', secret())
  const hub = new Hub(store)
  const pool = (hub.assistantPool = new ProcessPool(() => store.timeouts.warmMinutes * 60000))
  const owner = store.accounts.get('admin')!
  hub.personal = personalAssistant
  hub.personalRoots = []
  hub.personalMemory = true
  const { id } = hub.saveBot(owner, {
    id: '',
    name: 'scratch',
    enabled: true,
    users: [],
    skills: [],
    rules: [],
    prompt: '',
    backend: 'personal',
  })
  const create = () => hub.create(owner, { bot: id }).id
  const pid = (sid: string) => pool.idlePid('private:' + sid)
  const ask = async (sid: string, question: string) => {
    hub.post(store.sessions.get(sid)!, question)
    const signal = AbortSignal.timeout(6000)
    while (store.sessions.get(sid)!.job) await wait(5, undefined, { signal })
    const row = store.history(sid, 1)[0]
    assert.equal(row.role, 'assistant', row.body)
    return question === 'ordinary' ? row.body : JSON.parse(row.body)
  }
  t.after(async () => {
    await hub.close()
    store.db.close()
    for (const name of ['PATH', 'HOME', 'TMPDIR']) {
      if (before[name] === undefined) delete process.env[name]
      else process.env[name] = before[name]
    }
    const left = readdirSync(dir).filter((n) => n.startsWith('egri-assistant-'))
    rmSync(dir, { recursive: true, force: true })
    assert.deepEqual(left, [])
  })
  return { id, store, hub, pool, owner, ask, pid, create }
}

test('助手仅在相同可见历史续接，工具轮不保留，发布只清理空闲进程', async (t) => {
  const { ask, create, pool, pid } = fixture(t)
  const a = create(),
    b = create()
  await ask(a, 'first')
  const prior = pid(a)
  assert.ok(prior)
  assert.equal((await ask(b, 'another')).previous, '')
  assert.notEqual(pid(b), prior)
  const next = await ask(a, 'second')
  assert.equal(next.previous, 'first')
  assert.equal(next.history, undefined)
  assert.equal(pid(a), prior)
  await ask(a, 'tool')
  assert.equal(pid(a), undefined)
  assert.equal((await ask(a, 'clean')).previous, '')
  await pool.drainIdle()
  assert.equal(pid(a), undefined)
  assert.equal(pid(b), undefined)
})

test('普通私聊直接输出正文后按可见历史续接，两个会话仍然隔离', async (t) => {
  const { ask, create, pid } = fixture(t)
  const a = create(),
    b = create()
  assert.equal(await ask(a, 'ordinary'), 'Direct Markdown')
  const before = pid(a)
  assert.ok(before)
  assert.equal((await ask(b, 'another')).previous, '')
  assert.equal((await ask(a, 'second')).previous, 'ordinary')
  assert.equal(pid(a), before)
})

test('删除记忆、撤销再授予权限、关闭保温都会清除进程，旧记录不经历史重入', async (t) => {
  const { ask, create, pid, store, hub, id, owner } = fixture(t)
  const a = create()
  store.memory.add(id, 'admin', 'project', '测试安排在本周三。', 'manual')
  const note = store.memory.list(id, 'admin')[0]
  await ask(a, 'first')
  assert.ok(pid(a))
  store.memory.change(id, owner.id, note.id, note.updated)
  hub.changed()
  assert.equal(pid(a), undefined)
  assert.deepEqual(await ask(a, 'second'), { previous: '', question: 'second', history: 0 })
  const bot = store.bots.get(id)!
  hub.saveBot(owner, { ...bot, privateTools: false })
  hub.saveBot(owner, bot)
  assert.equal(pid(a), undefined)
  assert.deepEqual(await ask(a, 'third'), { previous: '', question: 'third', history: 0 })
  store.accounts.put({ ...owner, timeouts: { ...timeoutDefaults, warmMinutes: 0 } })
  hub.changed()
  assert.equal(pid(a), undefined)
  await ask(a, 'fourth')
  assert.equal(pid(a), undefined)
})

test('群、话题、发言人和私聊各自分区，私聊更换身份或授权不能沿用原范围', async (t) => {
  const { store, hub, pool, id, create } = fixture(t)
  const s = store.sessions.get(create())!
  const q = { role: 'user' as const, time: 1, body: 'q', source: 'feishu' as const, id: 'test' }
  const e = {
    platform: 'feishu' as const,
    chat: 'a',
    group: true,
    sender: 'u',
    id: 'q',
    mention: true,
    text: 'test',
  }
  s.inbox = 'feishu'
  s.links = [(s.replyTo = { platform: 'feishu', chat: e.chat })]
  s.replyOrigin = { sender: 'sender', scope: 'app', policy: 'policy' }
  store.sessions.put(s)
  const direct = privateConsultation(pool, store, s, q, true, false)!
  s.replyOrigin.sender = 'different'
  assert.notEqual(direct.scope, privateConsultation(pool, store, s, q, true, false)!.scope)
  const keys = [e, { ...e, chat: 'b' }, { ...e, sender: 'other' }, { ...e, threadId: 'topic' }].map(
    (x) => groupConsultation(pool, store, id, x)!.key,
  )
  assert.equal(new Set([...keys, direct.key]).size, 5)
  s.groupRoom = true
  store.sessions.put(s)
  hub.changed()
  assert.ok(!direct.current())
})
