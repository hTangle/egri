import { test } from 'node:test'
import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { setImmediate as tick } from 'node:timers/promises'
import type { NativeEntry, RemoteIndex, RemoteDetail, MessagePage } from '../shared.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { Store, secret } from '../server/store.ts'
import { entry, transcript } from '../server/runtime/history/types.ts'
import type { Line, Reader } from '../server/runtime/history/types.ts'
import { traceBounds, traceRows } from '../server/runtime/history/activity.ts'
import { titleRequest } from '../server/runtime/title.ts'
import { claudeLines } from '../server/runtime/history/claude.ts'
import { codexLines } from '../server/runtime/history/codex.ts'
import { openCodeExport } from '../server/runtime/history/opencode.ts'
import type { Execute } from '../server/runtime/execute.ts'

const directory = realpathSync(tmpdir())
const target = { agent: 'claude', directory, id: 'local' }
const meta = entry('abc', '会话', '提问', 100)
const ask: Line = { role: 'user', text: '提问', time: 10 }
const answer: Line = { role: 'agent', text: '回答', time: 11 }
const source = { op: 'importNative', ...target, nativeId: meta.id }
function fixture(run?: Execute) {
  const store = new Store(':memory:', secret())
  const lines = [ask, answer]
  let reads = 0
  const reader: Reader = {
    async list() {
      return [meta, { ...meta, modified: 90 }]
    },
    async read(_, id) {
      reads++
      return transcript({ ...meta, id }, lines)
    },
  }
  const options = {
    roots: [directory],
    files: { claude: 'fixture', codex: 'fixture' },
    readers: { claude: reader, codex: reader },
    run,
  }
  const runtime = new Runtime(store, options)
  const call = async (input: unknown) => runtime.request(input)
  const load = async (fields: object = {}) =>
    (await call({ ...source, ...fields })) as { id: string; added: number }
  const detail = (id: string) => runtime.request({ op: 'detail', id }) as RemoteDetail
  const list = async () => (await call({ op: 'nativeHistory', ...target })) as NativeEntry[]
  const index = () => runtime.request({ op: 'index' }) as RemoteIndex
  return { store, lines, reader, runtime, options, call, load, detail, list, index, reads: () => reads }
}

test('只读发现、并发和重启重试均以项目、Agent 和原生线程为准', async (t) => {
  const f = fixture()
  t.after(() => f.store.db.close())
  assert.deepEqual(await f.list(), [{ ...meta, existing: undefined }])
  assert.equal(f.reads(), 0)
  assert.equal(f.index().sessions.length, 0)
  const [a, b] = await Promise.all([f.load(), f.load()])
  assert.equal(a.id, b.id)
  assert.equal(f.reads(), 1)
  assert.equal(a.added + b.added, 2)
  const d = f.detail(a.id)
  assert.equal(d.session.active, false)
  assert.equal(d.session.imported, true)
  assert.equal(d.session.nativeId, meta.id)
  assert.equal((await f.list())[0].existing?.id, a.id)
  assert.notEqual((await f.load({ agent: 'codex' })).id, a.id)
  assert.notEqual((await f.load({ nativeId: 'another' })).id, a.id)
  await f.runtime.shutdown()
  const again = new Runtime(f.store, f.options)
  assert.deepEqual(await again.request(source), { id: a.id, added: 0 })
  assert.deepEqual((again.request({ op: 'detail', id: a.id }) as RemoteDetail).messages, d.messages)
})

test('允许有意重复的轮次，跨页同步只写缺少的后缀，保留归档', async (t) => {
  const f = fixture()
  t.after(() => f.store.db.close())
  const { id } = await f.load()
  const before = f.detail(id)
  await f.call({ op: 'action', id, action: 'archive' })
  for (let i = 0; i < 100; i++) f.lines.push(ask, answer)
  assert.deepEqual(await f.call({ op: 'syncNative', id }), { id, added: 200 })
  const d = f.detail(id)
  assert.equal(d.session.archived, true)
  assert.equal(d.messages.length, 200)
  assert.equal(new Set(d.messages.map((m) => m.id)).size, 200)
  const older = (await f.call({ op: 'older', id, before: d.before })) as MessagePage
  assert.deepEqual(older.messages, before.messages)
  assert.equal((await f.load()).added, 0)
})

test('目录、预览版本和权限重新核对，读取失败或来源改写不覆盖旧记录', async (t) => {
  const f = fixture()
  t.after(() => f.store.db.close())
  await assert.rejects(f.load({ directory: directory + '/nested' }))
  await assert.rejects(f.load({ nativeId: '../file' }))
  await assert.rejects(f.load({ modified: 80 }), /变化/)
  let calls = 0
  await assert.rejects(
    async () =>
      f.runtime.request(source, () => {
        if (++calls > 1) throw Error('revoked')
      }),
    /revoked/,
  )
  assert.equal(f.index().sessions.length, 0)
  const { id } = await f.load()
  const before = f.detail(id)
  f.lines[0] = { ...ask, text: '另一条历史' }
  await assert.rejects(f.load(), /分歧/)
  f.lines.splice(0, f.lines.length, ask)
  await assert.rejects(f.load(), /分歧/)
  f.reader.read = async () => {
    throw Error('private CLI stderr')
  }
  await assert.rejects(f.load(), /原生会话读取失败/)
  assert.deepEqual(f.detail(id), before)
})

test('导入时断开写入会回滚整个事务，重试仍可正常导入', async (t) => {
  const f = fixture()
  t.after(() => f.store.db.close())
  f.store.db.exec(`CREATE TRIGGER history_fail BEFORE INSERT ON runtime_messages
  WHEN json_extract(new.json,'$.role')='agent' BEGIN SELECT RAISE(ABORT,'fixture'); END`)
  await assert.rejects(f.load())
  assert.equal(f.index().sessions.length, 0)
  assert.equal(f.store.db.prepare('SELECT COUNT(*) AS n FROM runtime_messages').get()?.n, 0)
  f.store.db.exec('DROP TRIGGER history_fail')
  assert.equal((await f.load()).added, 2)
})

test('外部追加需先同步，续接仅使用已验证的原生 ID，同步不进入运行中的会话', async (t) => {
  let executed = 0,
    thread: string | undefined
  const f = fixture(async (_, prompt, out, signal) => {
    executed++
    thread = prompt.nativeId
    out.native(thread!)
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
    return undefined
  })
  t.after(async () => {
    await f.runtime.shutdown()
    f.store.db.close()
  })
  const { id } = await f.load()
  await f.call({ op: 'action', id, action: 'resume' })
  const send = () => f.call({ op: 'send', id, text: '继续' })
  f.lines.push(ask, answer)
  await assert.rejects(send(), /新消息/)
  assert.equal(executed, 0)
  assert.equal(f.detail(id).messages.length, 2)
  await f.call({ op: 'syncNative', id })
  const both = await Promise.allSettled([send(), send()])
  assert.equal(both.filter((r) => r.status === 'fulfilled').length, 1)
  assert.equal(executed, 1)
  assert.equal(thread, meta.id)
  await assert.rejects(f.load(), /正在执行/)
  await assert.rejects(f.call({ op: 'syncNative', id }))
  await f.call({ op: 'action', id, action: 'abort' })
  await tick()
  assert.equal(f.detail(id).session.thinking, false)
})

test('仅合并可见文本，保留同文不同 ID 的输入，拒绝跨目录或跨线程原始记录', () => {
  const base = {
    session_id: 's',
    type: 'user' as const,
    uuid: 'a',
    parent_agent_id: null,
    parent_tool_use_id: null,
    message: {
      role: 'user',
      content: [
        { type: 'text', text: '甲' },
        { type: 'tool_result', content: 'hidden' },
      ],
    },
  }
  const rows = claudeLines(
    [
      base,
      base,
      { ...base, uuid: 'b' },
      { ...base, uuid: 'c', parent_tool_use_id: 'sub' },
      {
        ...base,
        uuid: 'd',
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', text: 'hidden' },
            { type: 'text', text: '乙' },
          ],
        },
      },
    ],
    's',
  )
  assert.deepEqual(
    rows.map((m) => m.text),
    ['甲', '甲', '乙'],
  )
  assert.throws(() => claudeLines([base], 'elsewhere'))
  const item = { type: 'userMessage', id: 'a', content: [{ type: 'text', text: '问' }] }
  const codex = codexLines([
    {
      id: 't',
      itemsView: 'full',
      items: [
        item,
        item,
        { type: 'reasoning', text: 'hidden' },
        { type: 'commandExecution', text: 'hidden' },
        { type: 'agentMessage', id: 'b', text: '答' },
      ],
    },
  ])
  assert.deepEqual(
    codex.map((m) => m.text),
    ['问', '答'],
  )
  assert.throws(() => codexLines([{ itemsView: 'summary', items: [item] }]))
  const data = {
    info: { id: 's', location: { directory } },
    messages: [
      { type: 'user', text: '问' },
      {
        type: 'assistant',
        content: [
          { type: 'reasoning', text: 'hidden' },
          { type: 'text', text: '答' },
        ],
      },
      { type: 'tool', text: 'hidden' },
    ],
  }
  assert.deepEqual(
    openCodeExport(data, 's', directory).lines.map((m) => m.text),
    ['问', '答'],
  )
  assert.throws(() => openCodeExport(data, 's', '/other'))
  assert.throws(() => openCodeExport(data, 't', directory))
})

test('原生 CLI 返回已绑定的线程时不覆盖原会话，也不把回复写到错误的会话', async (t) => {
  const f = fixture(async (_file, _prompt, out) => {
    out.native(meta.id)
    out.finish('answer', 'unexpected')
    return undefined
  })
  t.after(() => f.store.db.close())
  const { id } = await f.load()
  const snapshot = f.detail(id)
  const fresh = (await f.call({ ...target, op: 'spawn' })) as { id: string }
  await f.call({ op: 'send', id: fresh.id, text: 'hello' })
  await tick()
  assert.deepEqual(f.detail(id), snapshot)
  assert.equal(f.detail(fresh.id).session.nativeId, undefined)
  assert.deepEqual(
    f.detail(fresh.id).messages.map((m) => m.role),
    ['user', 'error'],
  )
  assert.equal(f.index().sessions.length, 2)
})

test('从 Egri 发起的线程也可接回原生记录，首次同步后检查外部追加', async (t) => {
  const f = fixture(async (_file, _prompt, out) => {
    out.native(meta.id)
    out.finish('answer', answer.text)
    return undefined
  })
  t.after(() => f.store.db.close())
  const { id } = (await f.call({ ...target, op: 'spawn' })) as { id: string }
  await f.call({ op: 'send', id, text: ask.text })
  await tick()
  assert.deepEqual(await f.load(), { id, added: 0 })
  assert.equal(f.detail(id).session.active, true)
  f.lines.push(ask, answer)
  await assert.rejects(f.call({ op: 'send', id, text: '继续' }), /新消息/)
  assert.deepEqual(await f.call({ op: 'syncNative', id }), { id, added: 2 })
  assert.equal(f.index().sessions.length, 1)
})

test('旧版 Claude 记录只展示匹配轮次的工具与子工具，重复正文无法定位时不推测', () => {
  const user = { id: 'u', time: 10000, text: '问', role: 'user' as const }
  const reply = { id: 'a', time: 20000, text: '答', role: 'agent' as const }
  function frame(type: 'user' | 'assistant', time: number, content: unknown) {
    return {
      type,
      uuid: 'id-' + time,
      session_id: 'native',
      parent_tool_use_id: null,
      parent_agent_id: null,
      timestamp: new Date(time).toISOString(),
      message: { role: type, content },
    }
  }
  const start = frame('user', 10000, '问')
  const tool = frame('assistant', 11000, [
    { type: 'tool_use', id: 'call', name: 'Agent', input: { prompt: 'private-prompt' } },
  ])
  const end = frame('assistant', 20000, '答')
  const main = traceBounds([start, tool, end], user, reply)
  const titledStart = frame('user', 10000, '问\n\n' + titleRequest)
  const titledEnd = frame('assistant', 20000, '<!--egri-title:工具回放-->\n答')
  assert.equal(traceBounds([titledStart, tool, titledEnd], user, reply).length, 3)
  assert.throws(() => traceBounds([start, titledStart, tool, end], user, reply), /无法唯一/)
  assert.throws(
    () => traceBounds([start, tool, frame('user', 12000, '另一个问题'), end], user, reply),
    /无法唯一/,
  )
  assert.throws(() => traceBounds([start, start, tool, end], user, reply), /无法唯一/)
  const child = [
    frame('assistant', 2000, [
      { type: 'tool_use', id: 'prev', name: 'Bash', input: { command: 'private-other-turn' } },
    ]),
    frame('assistant', 12000, [
      { type: 'thinking', thinking: 'private-thought' },
      { type: 'tool_use', id: 'call', name: 'Bash', input: { command: 'pwd' } },
    ]),
    frame('user', 13000, [{ type: 'tool_result', tool_use_id: 'call', content: 'project' }]),
  ]
  const { messages } = traceRows(main, [child])
  assert.equal(messages.length, 2)
  assert.equal(messages[1].step?.child, true)
  assert.equal(messages[1].step?.output, 'project')
  assert.equal(messages[1].step?.durationMs, 1000)
  assert.equal(messages[0].step?.status, 'unknown')
  assert.doesNotMatch(JSON.stringify(messages), /private-/)
})
test('分歧显示共同轮次，摘要不带后文和权限，移除 Egri 记录保留原生历史', async (t) => {
  const f = fixture()
  t.after(() => f.store.db.close())
  f.lines.push({ ...ask, text: '稍后的提问' }, { ...answer, text: '稍后的回答' })
  const { id } = await f.load()
  f.lines[3] = { ...answer, text: 'CLI 新增' }
  const check = { op: 'historyPoints', id, native: true }
  const info = (await f.call(check)) as {
    common: number
    local: number
    native: number
    points: { seq: number }[]
  }
  assert.deepEqual([info.common, info.local, info.native], [1, 1, 1])
  assert.throws(() => f.runtime.request(check, () => {}, 'feishu'))
  const { id: draft } = (await f.call({ op: 'handoff', id, through: info.points[0].seq })) as { id: string }
  assert.doesNotMatch(f.detail(draft).reviewDraft!.text, /稍后/)
  assert.deepEqual(f.detail(draft).session.links, [])
  const remove = { op: 'removeRecord', id, confirm: true }
  await assert.rejects(f.call(remove))
  await f.call({ op: 'action', id, action: 'archive' })
  await f.call(remove)
  assert.throws(() => f.detail(id))
  assert.equal((await f.list()).length, 1)
})

test('OpenCode 分叉前后复核原生历史，新分支使用默认权限且无平台绑定', async (t) => {
  const { writeFileSync, rmSync, mkdtempSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(directory, 'acp-history-'))
  const file = join(dir, 'opencode')
  const store = new Store(':memory:', secret())
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  writeFileSync(
    file,
    `#!/usr/bin/env node
import {createInterface} from 'node:readline'
for await(const line of createInterface({input:process.stdin})){
 const {method,id,params,jsonrpc}=JSON.parse(line)
 if(jsonrpc!=='2.0')process.exit(2)
 const result=method==='initialize'?{agentCapabilities:{sessionCapabilities:{fork:{}}}}:
 method==='session/fork'&&params.sessionId==='ses_source'&&params.cwd===process.cwd()&&params.mcpServers.length===0?{sessionId:'ses_copy'}:null
 console.log(JSON.stringify({jsonrpc,id,result}))
}`,
    { mode: 0o700 },
  )
  let tamper = true
  const reader: Reader = {
    async list() {
      return []
    },
    async read(_, id) {
      return transcript({ ...meta, id }, [
        ask,
        answer,
        ask,
        { ...answer, text: tamper && id === 'ses_copy' ? '其他会话' : '第二轮' },
      ])
    },
  }
  const runtime = new Runtime(store, {
    roots: [dir],
    files: { opencode: file },
    readers: { opencode: reader },
  })
  const { id } = (await runtime.request({
    op: 'importNative',
    id: 'local',
    agent: 'opencode',
    directory: dir,
    nativeId: 'ses_source',
  })) as { id: string }
  const { points } = (await runtime.request({ op: 'historyPoints', id, native: true })) as {
    points: { seq: number; point?: string }[]
  }
  assert.equal(points[0].point, undefined)
  assert.equal(points[1].point, 'acp-tip')
  const fork = { op: 'forkAt', id, seq: points[1].seq, point: points[1].point }
  assert.throws(() => runtime.request(fork, () => {}, 'feishu'))
  await assert.rejects(async () => runtime.request({ ...fork, seq: points[0].seq }), /历史已变化/)
  await assert.rejects(async () => runtime.request(fork), /分歧/)
  assert.equal((runtime.request({ op: 'index' }) as RemoteIndex).sessions.length, 1)
  tamper = false
  const branch = (await runtime.request(fork)) as { id: string }
  const next = runtime.detail(branch.id).session
  assert.equal(next.nativeId, 'ses_copy')
  assert.equal(next.permission, 'default')
  assert.deepEqual(next.links, [])
  assert.equal(runtime.detail(id).session.nativeId, 'ses_source')
})
