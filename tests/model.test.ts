import { createServer } from 'node:http'
import { once } from 'node:events'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { Hub } from '../server/hub.ts'
import { markdown } from '../server/assistant-actions.ts'
import { privacyInstruction } from '../server/bot-privacy.ts'
import { Store, secret } from '../server/store.ts'

test('对话模型只获得当前咨询的消息、系统提示和该机器人的技能', async (t) => {
  const calls: { model: string; messages: { role: string; content: string }[] }[] = []
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions' || req.headers.authorization !== 'Bearer example') {
      res.writeHead(400)
      res.end()
      return
    }
    let body = ''
    for await (const part of req) body += part
    calls.push(JSON.parse(body))
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ choices: [{ message: { content: '咨询结果' } }] }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
  })
  const addr = server.address()
  assert(addr && typeof addr !== 'string')
  const store = new Store(':memory:', secret())
  const hub = new Hub(store, false, {
    name: 'test',
    token: 'example',
    url: 'http://127.0.0.1:' + addr.port + '/v1/',
  })
  const admin = store.accounts.get('admin')!
  const { id: member } = hub.saveMember(admin, {
    id: '',
    enabled: true,
    name: '成员',
    role: 'member',
    ids: {},
  })
  assert.equal(hub.view(admin).model, 'test')
  assert.equal(hub.view(store.accounts.get(member)!).model, '')
  const { id } = hub.saveBot(admin, {
    id: '',
    backend: 'model',
    name: '助手',
    enabled: true,
    prompt: '简洁回答',
    skills: [{ name: '流程', content: '申请流程说明' }],
    rules: [],
    users: [],
  })
  const other = hub.create(admin, { bot: id })
  store.add(other.id, { body: '其他会话', role: 'user' })
  const s = hub.create(admin, { bot: id })
  for (const msg of ['申请资料', '接下来呢']) {
    hub.post(hub.get(admin, s.id), msg)
    for (let i = 0; i < 100 && hub.get(admin, s.id).job; i++) await delay(30)
    assert.equal(store.history(s.id).at(-1)?.body, '咨询结果')
  }
  assert.equal(calls[1].model, 'test')
  assert.deepEqual(
    calls[1].messages.map((m) => m.content),
    [
      '简洁回答\n\n' + privacyInstruction + '\n\n' + markdown + '\n\n流程\n申请流程说明',
      '申请资料',
      '咨询结果',
      '接下来呢',
    ],
  )
  store.db.close()
})
