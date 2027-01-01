import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { appFor } from '../server/app.ts'
import { Hub } from '../server/hub.ts'
import { SessionBridge, configureBridge, visible } from '../server/bridge.ts'
import type { Transport } from '../server/bridge.ts'
import type { Row } from '../server/bridge-messages.ts'
import { Store, profile, secret, key } from '../server/store.ts'
import { previewBridge } from '../server/bridge-preview.ts'
import type { Source } from '../shared.ts'

function fixture() {
  const store = new Store(':memory:', secret())
  const hub = new Hub(store)
  const me = store.accounts.put({ ...store.accounts.get('admin')!, ids: { feishu: 'U' } })
  const admin = profile(me)
  const app = appFor(hub)
  const post = (body: object, uid: string = 'admin') =>
    app.inject({
      url: '/api/bridge',
      method: 'POST',
      payload: body,
      cookies: uid ? { egri: store.ticket(uid) } : {},
    })
  const dm = (text: string, patch: Partial<Source> = {}) =>
    hub.dispatch({
      platform: 'feishu',
      sender: 'U',
      chat: 'D',
      id: key(),
      group: false,
      mention: true,
      text,
      ...patch,
    })
  const sent: string[] = []
  hub.platforms.feishu = 'online'
  hub.send = async (l, t) => {
    sent.push(l.platform + ' ' + t)
  }
  return { hub, admin, app, store, post, dm, sent }
}
test('远端只授权指定的开发身份，不允许其他管理员、成员、群聊或未登录者复用连接', async (t) => {
  const { hub, admin, app, post, dm } = fixture()
  t.after(() => app.close())
  previewBridge(hub, [])
  assert.equal((await post({ op: 'index' }, '')).statusCode, 401)
  for (const role of ['member', 'dev', 'admin'] as const) {
    const { id } = hub.saveMember(admin, { ...admin, id: '', role, ids: { feishu: role } })
    if (role === 'member') hub.bridge.set(id, hub.bridge.get('admin')!)
    assert.equal((await post({ op: 'index' }, id)).statusCode, 403)
    await assert.rejects(dm('!bridge', { sender: role }), /未获授权/)
  }
  assert.doesNotMatch((await dm('!bridge', { group: true })) ?? '', /web-console/)
  const result = await post({ op: 'index' })
  assert.equal(result.statusCode, 200)
  assert.equal(result.json().machines.length, 2)
  assert.equal((await post({ op: 'files', id: 'web-console', kind: 'file', path: '../x' })).statusCode, 400)
  assert.equal(
    (await post({ op: 'spawn', id: 'dev', agent: 'codex', directory: '/other', worktree: false }))
      .statusCode,
    400,
  )
  assert.equal((await post({ op: 'action', id: 'web-console', action: 'kill' })).statusCode, 400)
})
test('远端私聊只允许管理员操作，降级后保留历史查询，参数读取期间撤权也生效', async (t) => {
  const { hub, admin, app, dm } = fixture()
  t.after(() => app.close())
  const { id } = hub.saveMember(admin, { ...admin, id: '', ids: { feishu: 'team' } })
  const sender = (text: string) => dm(text, { sender: 'team' })
  const downgrade = () => hub.saveMember(admin, { ...admin, id, role: 'dev', ids: { feishu: 'team' } })
  let revoke = false
  const writes: string[] = []
  const remote = new SessionBridge(
    hub,
    id,
    { url: 'local', web: '', token: secret() },
    async (path, body) => {
      if (body) writes.push(path)
      if (path === 'sessions/abc') {
        if (revoke) downgrade()
        return { session: { id: 'abc', active: true, metadata: { name: '开发' } } }
      }
      return { messages: [], page: { epoch: 2 } }
    },
  )
  hub.bridge.set(id, remote)
  await sender('!bridge abc')
  revoke = true
  await assert.rejects(sender('!model gpt-5.5'), /管理员/)
  revoke = false
  assert.match((await sender('!history'))!, /暂无历史消息/)
  for (const command of [
    '!bridge new dev codex /srv',
    '!resume',
    '!stop',
    '!switch',
    '!plan plan',
    '!steer 新任务',
    '修改文件',
  ]) {
    await assert.rejects(sender(command), /管理员/)
  }
  assert.deepEqual(writes, [])
})
test('远端会话审批只处理当前请求，参数变更、IM 同步、切换本地会话互不串线', async (t) => {
  const { hub, admin, app, post, dm } = fixture()
  t.after(() => app.close())
  previewBridge(hub, [])
  hub.claim('dev', { host: 'worker', agents: ['codex'], projects: [{ name: 'project', branch: 'main' }] })
  const local = hub.create(admin, { agent: 'codex', project: 'project' })
  await dm('!use ' + local.id)
  const id = 'web-console'
  const cmd = { id, op: 'decide', request: 'test-login', allow: true }
  assert.equal((await post(cmd)).statusCode, 200)
  assert.equal((await post(cmd)).statusCode, 409)
  assert.match((await dm('!bridge ' + id))!, /已同步/)
  assert.equal(hub.get(admin, local.id).links.length, 0)
  await dm('!model gpt-5.5')
  await dm('!effort low')
  let data = (await post({ op: 'detail', id })).json()
  assert.equal(data.session.model, 'gpt-5.5')
  assert.equal(data.session.effort, 'low')
  assert.deepEqual(data.session.links, ['feishu'])
  assert.equal(data.approvals.length, 0)
  assert.equal(data.tokens.input, 3268)
  await dm('!use ' + local.id)
  data = (await post({ op: 'detail', id })).json()
  assert.deepEqual(data.session.links, [])
  assert.equal(hub.get(admin, local.id).links.length, 1)
  assert.match((await dm('!bridge machines'))!, /!bridge new dev codex \/srv\/web-console/)
  await assert.rejects(dm('!bridge new dev codex /other'), /工作目录/)
  assert.match((await dm('!bridge new dev codex /srv/web-console'))!, /已同步/)
  assert.equal(hub.get(admin, local.id).links.length, 0)
  assert.equal(hub.bridge.get('admin')!.mine().length, 1)
})
test('远端同步从绑定位置开始，按复合游标去重，失败重试，身份变更立即撤销', async (t) => {
  const { hub, admin, store, app, dm, sent } = fixture()
  t.after(() => app.close())
  const rows: Row[] = [
    {
      id: 'm',
      seq: 1,
      createdAt: 4,
      invokedAt: 4,
      localId: 'old',
      content: { role: 'user', content: '过去的消息' },
    },
  ]
  const mock: Transport = async (path, body) => {
    if (path === 'sessions/abc') return { session: { id: 'abc', active: true, metadata: { name: '测试' } } }
    assert.ok(path.startsWith('sessions/abc/messages'))
    if (body) {
      const message = body as { text: string; localId: string }
      rows.push({
        id: 'user',
        seq: 2,
        createdAt: 6,
        invokedAt: 6,
        localId: message.localId,
        content: { role: 'user', content: message.text },
      })
      return { ok: true }
    }
    const q = new URL('http://test/' + path).searchParams
    const seq = Number(q.get('afterSeq'))
    if (seq) assert.equal(Number(q.get('afterAt')), rows[seq - 1].invokedAt)
    return { messages: rows.slice(seq), page: { epoch: 2 } }
  }
  const cfg = { url: 'local', web: '', token: secret() }
  const h = new SessionBridge(hub, 'admin', cfg, mock)
  hub.bridge.set('admin', h)
  await dm('!bridge abc')
  await dm('from DM', { id: 'event' })
  await dm('from DM', { id: 'event' })
  assert.equal(rows.length, 2)
  rows.push({
    id: 'web',
    seq: 3,
    createdAt: 7,
    invokedAt: 8,
    localId: 'web',
    content: { role: 'user', content: 'from web' },
  })
  const send = hub.send
  hub.send = async () => {
    throw Error('offline')
  }
  await h.sync()
  hub.send = send
  const restarted = new SessionBridge(hub, 'admin', cfg, mock)
  hub.bridge.set('admin', restarted)
  await restarted.sync()
  await restarted.sync()
  assert.deepEqual(sent, ['feishu 我 · from web'])
  const answer = '## 结果\n\n- **通过** `demo`'
  const rendered: string[] = []
  hub.send = async (_, text, __, options) => {
    if (options?.markdown) rendered.push(text)
  }
  rows.push({
    id: 'result',
    seq: 4,
    createdAt: 9,
    invokedAt: 9,
    content: { role: 'agent', content: { type: 'text', text: answer } },
  })
  await restarted.sync()
  await restarted.sync()
  assert.deepEqual(rendered, [answer])
  hub.saveMember(admin, { ...admin, ids: { feishu: 'new' } })
  assert.equal(restarted.mine().length, 0)
  assert.equal(store.accounts.get('admin')?.ids.feishu, 'new')
})
test('远端可见文本兼容 Claude 和 Codex，丢弃思考、流式快照和工具结果', () => {
  const parse = (type: string, data: unknown) =>
    visible({ id: 'a', seq: 1, createdAt: 5, content: { role: 'agent', content: { type, data } } })?.text
  assert.equal(parse('codex', { type: 'message', message: 'Hello' }), 'Hello')
  assert.equal(parse('codex', { type: 'message', message: '...', streamSnapshot: true }), undefined)
  assert.equal(parse('codex', { type: 'reasoning', message: '...' }), undefined)
  assert.equal(
    parse('output', {
      type: 'assistant',
      message: {
        content: [
          { type: 'thinking', thinking: 'skip' },
          { type: 'text', text: 'answer' },
        ],
      },
    }),
    'answer',
  )
  assert.equal(
    parse('output', { type: 'user', message: { content: [{ type: 'tool_result', content: 'skip' }] } }),
    undefined,
  )
})
test('远端 REST 令牌只在服务端使用，失效自动刷新，新建 Codex 使用默认审批', async (t) => {
  const { hub, app, post, admin } = fixture()
  const token = secret()
  let login = 0
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    const send = (obj: unknown) => res.end(JSON.stringify(obj))
    if (req.url === '/api/auth') {
      assert.deepEqual(JSON.parse(raw), { accessToken: token })
      return send({ token: 'test-' + ++login })
    }
    if (req.headers.authorization === 'Bearer test-1') {
      res.statusCode = 401
      return send({})
    }
    assert.equal(req.headers.authorization, 'Bearer test-2')
    if (req.url === '/api/machines')
      return send({ machines: [{ id: 'device', metadata: { workspaceRoots: ['/sample'] } }] })
    assert.equal(req.url, '/api/machines/device/spawn')
    assert.deepEqual(JSON.parse(raw), {
      directory: '/sample',
      agent: 'codex',
      sessionType: 'worktree',
      permissionMode: 'default',
      model: 'gpt-5.4',
      modelReasoningEffort: 'high',
    })
    return send({ type: 'success', sessionId: 'remote' })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.close()
    await app.close()
  })
  configureBridge(hub, {
    EGRI_BRIDGE_URL: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
    EGRI_BRIDGE_PUBLIC_URL: 'https://work.example.org',
    EGRI_BRIDGE_TOKEN: token,
  })
  assert.deepEqual(hub.view(admin).bridge, { web: 'https://work.example.org' })
  assert.equal(JSON.stringify(hub.view(admin)).includes(token), false)
  const r = await post({
    op: 'spawn',
    id: 'device',
    directory: '/sample',
    agent: 'codex',
    model: 'gpt-5.4',
    effort: 'high',
    worktree: true,
  })
  assert.deepEqual(r.json(), { id: 'remote' })
  assert.equal(login, 2)
})

test('OpenCode 的复合审批 ID 按路径段编码，仍须核对当前请求和工具类型', async (t) => {
  const { hub, app, post } = fixture()
  t.after(() => app.close())
  const calls: string[] = []
  const cfg = { url: 'local', web: '', token: secret() }
  const requests = {
    'call_1#one-time': { tool: 'pwd', arguments: { command: 'pwd' } },
    'call_2#ask': { tool: 'AskUserQuestion', arguments: {} },
  }
  hub.bridge.set(
    'admin',
    new SessionBridge(hub, 'admin', cfg, async (path) => {
      if (path === 'sessions/test') return { session: { id: 'test', agentState: { requests } } }
      calls.push(path)
      return { ok: true }
    }),
  )
  const decide = async (request: string) =>
    (await post({ op: 'decide', id: 'test', request, allow: false })).statusCode
  assert.equal(await decide('call_1#one-time'), 200)
  assert.equal(await decide('call_1#other'), 409)
  assert.equal(await decide('call_2#ask'), 400)
  assert.equal(await decide('a/../b'), 400)
  assert.deepEqual(calls, ['sessions/test/permissions/call_1%23one-time/deny'])
})

test('独立演示环境使用与正式设备相同的目录格式，区分 Claude 与 Codex 的强度', async (t) => {
  const { hub, app, post } = fixture()
  t.after(() => app.close())
  previewBridge(hub, [])
  const machine = { op: 'machineModels', id: 'dev', directory: '/srv/web-console' }
  const claude = (await post({ ...machine, agent: 'claude' })).json()
  assert.deepEqual(claude.models.find((m: { id: string }) => m.id === 'haiku').efforts, [])
  assert.deepEqual((await post({ op: 'models', id: 'docs' })).json(), claude)
  const codex = (await post({ ...machine, agent: 'codex' })).json()
  assert.ok(codex.defaultEfforts.includes('high'))
})
