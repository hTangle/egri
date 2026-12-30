import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Store, secret } from '../server/store.ts'
import { Hub } from '../server/hub.ts'
import { SessionBridge, operation } from '../server/bridge.ts'
import { appFor } from '../server/app.ts'
import { transcript } from '../server/bridge-messages.ts'
import { nativeAgents } from '../shared.ts'
import type { RemoteDetail, RemoteMessage, RemoteSession } from '../shared.ts'
import { mergeMessages, prepend, reconcile } from '../src/remote-messages.ts'

const directory = '/src/测试 & #1'
const request = { op: 'importNative', id: 'm', agent: 'codex', directory, nativeId: 'n1' }

function setup(t: import('node:test').TestContext, agent = 'codex', sessionIdField = 'bridgeSessionId') {
  const store = new Store(':memory:', secret())
  const hub = new Hub(store)
  const app = appFor(hub)
  t.after(async () => {
    await app.close()
    store.db.close()
  })
  const state = {
    roots: [directory],
    machineId: 'm',
    active: false,
    imported: false,
    imports: 0,
    path: directory,
    source: 'n1',
    epoch: 3,
    conflict: false,
  }
  const session = () => ({
    id: 'r1',
    active: state.active,
    metadata: {
      path: state.path,
      machineId: 'm',
      flavor: agent,
      [agent + 'SessionId']: state.source,
    },
  })
  const remote = new SessionBridge(
    hub,
    'admin',
    { url: 'http://127.0.0.1', web: '', token: secret(), sessionIdField },
    async (path, body) => {
      if (path === 'machines')
        return { machines: [{ id: 'm', active: true, metadata: { workspaceRoots: state.roots } }] }
      if (path === 'sessions')
        return {
          sessions: state.imported
            ? [{ ...session(), metadata: { ...session().metadata, agentSessionId: state.source } }]
            : [],
        }
      if (path === 'sessions/r1') return { session: session() }
      if (path.startsWith('sessions/r1/messages?')) {
        const q = new URL(path, 'http://localhost').searchParams
        assert.equal(q.has('epoch'), false)
        const older = q.has('beforeSeq')
        if (older) {
          assert.equal(q.get('beforeSeq'), '13')
          assert.equal(q.get('beforeAt'), '22')
        }
        return {
          messages: [],
          page: { epoch: state.epoch, hasMore: !older, nextBeforeSeq: 13, nextBeforeAt: 22 },
        }
      }
      if (path.startsWith(agent + '/sessions?')) {
        const q = new URL(path, 'http://localhost').searchParams
        assert.equal(q.get('machineId'), 'm')
        assert.equal(q.get('cwd'), directory)
        return {
          machineId: state.machineId,
          sessions: [
            {
              id: 'n1',
              title: '示例',
              cwd: directory,
              modifiedAt: 5,
              lastUserMessage: '预览',
              file: '/private',
              config: 'hidden',
            },
            { id: 'n2', title: '另一个目录', cwd: directory + '/sub', modifiedAt: 7 },
            { id: 'n3', title: '目录未知', modifiedAt: 9 },
            ...(agent === 'opencode' ? [{ id: 'empty', title: '', cwd: directory, modifiedAt: 10 }] : []),
          ],
        }
      }
      if (path === (agent === 'codex' ? 'codex/sync-session' : agent + '/import-sessions')) {
        state.imports++
        assert.deepEqual(body, { machineId: 'm', cwd: directory, sessionIds: ['n1'] })
        if (state.conflict) return { results: [{ error: { code: 'transcript_diverged' } }] }
        state.imported = true
        if (agent === 'codex') return { syncedCount: 1, sessionIds: ['n1'], [sessionIdField + 's']: ['r1'] }
        return { machineId: 'm', results: [{ sessionId: 'n1', [sessionIdField]: 'r1', action: 'created' }] }
      }
      assert.fail('unexpected request ' + path)
    },
  )
  hub.bridge.set('admin', remote)
  const run = (o: object) => remote.run(operation.parse(o))
  return { run, state, store, app }
}

for (const agent of nativeAgents)
  test(agent + ' 原生历史按设备和项目读取，重复导入合并，在运行时只打开', async (t) => {
    const { run, state } = setup(t, agent)
    const input = { ...request, agent }
    const list = await run({ ...input, op: 'nativeHistory' })
    assert.deepEqual(list, [
      { id: 'n1', title: '示例', preview: '预览', modified: 5, count: undefined, existing: undefined },
    ])
    const [a, b] = await Promise.all([run(input), run(input)])
    assert.deepEqual(a, { id: 'r1', action: 'created' })
    assert.deepEqual(a, b)
    assert.equal(state.imports, 1)
    state.active = true
    assert.deepEqual(await run(input), { id: 'r1', action: 'opened' })
    assert.equal(state.imports, 1)
  })

test('原生历史拒绝未授权用户、过期项目、跨目录 ID 和来源不匹配的导入结果', async (t) => {
  const { run, state, app, store } = setup(t)
  const ticket = store.ticket('admin')
  const post = (payload: object, egri = '') =>
    app.inject({ method: 'POST', url: '/api/bridge', cookies: { egri }, payload })
  assert.equal((await post(request)).statusCode, 401)
  store.accounts.put({ ...store.accounts.get('admin')!, id: 'u', role: 'member' })
  assert.equal((await post(request, store.ticket('u'))).statusCode, 403)
  assert.equal((await post({ ...request, agent: 'unknown' }, ticket)).statusCode, 400)
  await assert.rejects(run({ ...request, nativeId: 'n2' }), /未找到/)
  await assert.rejects(run({ ...request, id: 'other' }), /工作目录/)
  state.machineId = 'other'
  await assert.rejects(run(request), /来源不匹配/)
  state.machineId = 'm'
  state.roots = []
  await assert.rejects(run(request), /工作目录/)
  assert.equal(state.imports, 0)
  state.roots = [directory]
  state.source = 'wrong'
  await assert.rejects(run(request), /目标会话不匹配/)
  state.source = 'n1'
  state.path = '/different'
  await assert.rejects(run(request), /目标会话不匹配/)
})

test('历史冲突不会另建会话或覆盖已有参数', async (t) => {
  const { run, state } = setup(t, 'claude')
  state.conflict = true
  await assert.rejects(run({ ...request, agent: 'claude' }), /不一致/)
  state.conflict = false
  await run({ ...request, agent: 'claude' })
  assert.equal(state.imports, 2)
})

test('读取早期消息使用 Hub 的双字段游标，隐藏消息占满整页也可继续，版本变化拒绝拼接', async (t) => {
  const { run, state } = setup(t)
  const d = (await run({ op: 'detail', id: 'r1' })) as RemoteDetail
  assert.deepEqual(d.before, { at: 22, seq: 13, epoch: 3 })
  const page = { op: 'older', id: 'r1', before: d.before }
  assert.deepEqual(await run(page), { epoch: 3, messages: [], before: undefined })
  state.epoch++
  await assert.rejects(run(page), /历史已变更/)
})

test('Codex 恢复只合并同线程的完整前缀回放，保留真实重复轮次和不同内容', () => {
  const rows = [
    'codex-desktop:a:0',
    'codex-desktop:a:1',
    'codex:a:user:abc',
    'codex:a:turn:item:agent_message',
    'web-1',
    'web-2',
  ].map((localId, i) => ({
    id: String(i),
    seq: i + 1,
    localId,
    createdAt: i,
    content: { role: i % 2 ? 'agent' : 'user', content: { type: 'text', text: i % 2 ? '好' : '继续' } },
  }))
  assert.deepEqual(
    transcript(rows).map((m) => m.id),
    ['2', '3', '4', '5'],
  )
  assert.equal(transcript(rows.slice(0, 3)).length, 3)
  assert.equal(mergeMessages(transcript(rows.slice(0, 2)), transcript(rows.slice(2))).length, 4)
  rows[3].localId = 'codex:b:turn:item:agent_message'
  assert.equal(transcript(rows).length, 6)
  rows[3].localId = 'codex:a:turn:item:agent_message'
  rows[3].content.content.text = '不同回答'
  assert.equal(transcript(rows).length, 6)
})

test('实时正文与详情并发时保持最新版本，翻页不重复，历史重写后清空旧页', () => {
  const part = (seq: number, live = true): RemoteMessage => ({
    seq,
    id: 'stream:x',
    time: seq,
    role: 'agent',
    text: String(seq),
    live,
  })
  const first = { ...part(1, false), id: 'start' }
  const tail: RemoteDetail = {
    session: { id: 'r1' } as RemoteSession,
    approvals: [],
    todos: [],
    messages: [part(2)],
    epoch: 1,
    before: { seq: 2, at: 2, epoch: 1 },
  }
  const expanded = prepend(tail, { messages: [first, part(2)], epoch: 1 })
  const updated = reconcile(expanded, tail, [part(3)])
  assert.deepEqual(updated.messages, [first, part(3)])
  assert.deepEqual(mergeMessages(updated.messages, [part(2)]), updated.messages)
  assert.deepEqual(mergeMessages(updated.messages, [part(4, false), part(5)]), [first, part(4, false)])
  assert.deepEqual(reconcile(updated, { ...tail, epoch: 2 }, []).messages, tail.messages)
  assert.equal(prepend(updated, { epoch: 3, messages: [] }), updated)
})

test('跨 200 条事件加载早期消息后，实时尾页前移保留前缀，整页断档时回到最新游标', () => {
  const rows: RemoteMessage[] = Array.from({ length: 420 }, (_, i) => ({
    id: String(i + 1),
    time: i + 1,
    seq: i + 1,
    role: 'agent',
    text: String(i + 1),
  }))
  const tail: RemoteDetail = {
    session: { id: 's' } as RemoteSession,
    messages: rows.slice(10, 210),
    epoch: 0,
    before: { seq: 11, at: 11, epoch: 0 },
    approvals: [],
    todos: [],
  }
  const full = prepend(tail, { messages: rows.slice(0, 10), epoch: 0 })
  const more = reconcile(
    full,
    { ...tail, before: { seq: 21, at: 21, epoch: 0 }, messages: rows.slice(20, 220) },
    [rows[220]],
  )
  assert.deepEqual(more.messages, rows.slice(0, 221))
  assert.equal(more.before, undefined)
  const gap = reconcile(
    full,
    { ...tail, before: { seq: 221, at: 221, epoch: 0 }, messages: rows.slice(220) },
    [],
  )
  assert.equal(gap.before?.seq, 221)
  assert.deepEqual(gap.messages, rows.slice(220))
})

test('远程连接按配置读取目标会话字段并核对来源', async (t) => {
  for (const agent of ['codex', 'claude']) {
    const { run } = setup(t, agent, 'sampleSessionId')
    const result = await run({ ...request, agent })
    assert.equal((result as { id: string }).id, 'r1')
  }
})
