import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { FeishuOutbox } from '../server/feishu-outbox.ts'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { fixture } from './feishu-fixture.ts'

const group = { chat: 'group', group: true, mention: true, id: 'question' }
const answer = (replyMode: unknown, text: string) => ({
  answer: text,
  assistantCalls: {
    egri_reply: { replyMode },
    egri_participate: { action: 'reply', participation: 'help', replyMode },
  },
})

function setup(t: TestContext) {
  const f = fixture(t)
  f.hub.readGroup = async () => []
  let online = true
  const outbox = new FeishuOutbox(
    f.store,
    () => 'feishu',
    () => online,
  )
  f.hub.outbox = outbox
  const sent = () => f.log.map((row) => [row.action, row.target])
  return {
    ...f,
    outbox,
    sent,
    online(value: boolean) {
      online = value
      outbox.wake()
    },
  }
}

test('慢速群问答在原引用进度卡完成，不按耗时开话题、不另调模型', async (t) => {
  const f = setup(t)
  const invoke = f.hub.personal!
  const systems: string[] = []
  f.hub.personal = async (job, signal) => {
    assert.equal(job.idleOnly, true)
    systems.push(job.system ?? '')
    return invoke(job, signal)
  }
  const prompt = f.event('你好', { ...group, root: 'other', parent: 'other' })
  await f.hub.inbound(prompt)
  await f.hub.inbound(prompt)
  await f.advance(60000)
  assert.deepEqual(f.sent(), [['reply', group.id]])
  assert.match(f.log[0].body, /正在处理/)
  f.complete(answer('chat', '你好！'))
  await tick()
  await f.advance(20000)
  assert.deepEqual(f.sent(), [
    ['reply', group.id],
    ['patch', 'card-1'],
  ])
  assert.equal(systems.length, 1)
  assert.match(systems[0], /replyMode/)
  assert.match(f.log[1].body, /已完成.*你好！/)
  assert.equal(f.history().at(-1)?.delivery?.state, 'sent')
  assert.equal(f.outbox.pending().length, 0)
})

test('群聊原卡增量显示安全句子，跨片段的本地路径不进入预览', async (t) => {
  const f = setup(t)
  const invoke = f.hub.personal!
  let emit: ((text: string) => void) | undefined
  f.hub.personal = async (job, signal) => {
    emit = job.onText
    return invoke(job, signal)
  }
  await f.hub.inbound(f.event('请介绍进展', group))
  await tick()
  assert.ok(emit)
  emit('**第一步**已经完成。后续还在生成')
  await f.advance(600)
  assert.match(f.log[0].body, /第一步.*已经完成。 ▍/)
  emit('，检查 /ho')
  emit('me/example/folder。')
  await f.advance(1500)
  assert.match(f.log[1].body, /已生成/)
  f.complete(answer('chat', '核对结束。'))
  await tick()
  assert.deepEqual(f.sent(), [
    ['reply', group.id],
    ['patch', 'card-1'],
    ['patch', 'card-1'],
  ])
  assert.match(f.log[2].body, /已完成.*核对结束/)
  assert.doesNotMatch(JSON.stringify(f.log), /后续还在生成|example|!stop/)
})

test('话题中的短答、指令返回原话题，缺失根消息时回复原提问，不把话题 ID 当消息 ID', async (t) => {
  const f = setup(t)
  const topic = { ...group, threadId: 'omt_topic', root: 'root', parent: 'child' }
  await f.hub.inbound(f.event('问题', topic))
  f.complete(answer('chat', '答复'))
  await tick()
  await f.hub.inbound(f.event('!help', { ...topic, id: 'command' }))
  await f.hub.inbound(f.event('!id', { ...group, id: 'no-root', threadId: 'omt_topic' }))
  await f.hub.inbound(f.event('!help', { ...group, id: 'plain' }))
  assert.deepEqual(f.sent(), [
    ['thread', 'root'],
    ['thread', 'root'],
    ['thread', 'no-root'],
    ['reply', 'plain'],
  ])
})

test('即时短答也能由模型决定开话题，关闭记忆后仍只调用一次，不能指定其他目标', async (t) => {
  const f = setup(t)
  const bot = f.store.bots.get(f.id)!
  f.hub.saveBot(f.owner, { ...bot, defaultGroupRule: { activity: 'mention', reply: 'auto' } })
  const systems: string[] = []
  f.hub.personal = async (job) => {
    systems.push(job.system ?? '')
    return {
      answer: '请补日志',
      assistantCalls: { egri_reply: { replyMode: 'thread' } },
    }
  }
  await f.hub.inbound(f.event('持续排查', group))
  await tick()
  assert.equal(systems.length, 1)
  assert.match(systems[0], /replyMode/)
  assert.doesNotMatch(systems[0], /"topics"/)
  assert.deepEqual(f.sent(), [['thread', group.id]])
  assert.equal(f.history().at(-1)?.body, '请补日志')
  assert.equal(JSON.parse(f.log[0].body).text, '请补日志')
})

test('分条发送不改变模型选择，超过三千字符仍可直接回复原消息', async (t) => {
  const f = setup(t)
  await f.hub.inbound(f.event('原问题', group))
  f.complete(answer('chat', '好'.repeat(3000) + '尾段'))
  await tick()
  assert.deepEqual(f.sent(), [
    ['reply', group.id],
    ['reply', group.id],
  ])
  assert.equal(JSON.parse(f.log[1].body).text, '尾段')
  assert.equal(f.history().at(-1)?.delivery?.state, 'sent')
})

test('快速多段答复在话题发送，群队列等到最后一段送达才处理下个问题', async (t) => {
  const f = setup(t)
  const next = f.event('第二问', { ...group, id: 'next' })
  let calls = 0
  f.hub.personal = async () =>
    ++calls === 1 ? answer('thread', '😀'.repeat(3001)) : answer('chat', '短答')
  f.online(false)
  await f.hub.inbound(f.event('第一问', group))
  await f.hub.inbound(next)
  await tick()
  assert.equal(calls, 1)
  const [pending] = f.outbox.pending()
  assert.ok(pending.kind === 'reply' && pending.to.thread === group.id)
  f.online(true)
  await tick()
  assert.equal(calls, 2)
  assert.deepEqual(f.sent(), [
    ['thread', group.id],
    ['thread', group.id],
    ['reply', 'next'],
  ])
  assert.equal(f.outbox.pending().length, 0)
})

test('未送达的答复在重连后按原投递记录恢复，不需要模型重新选择', async (t) => {
  const f = setup(t)
  f.online(false)
  await f.hub.inbound(f.event('问题', group))
  f.complete({ answer: '😀'.repeat(3000) })
  await tick()
  const [job] = f.outbox.pending()
  assert.ok(job.kind === 'reply' && job.to.quote === group.id && !job.to.thread)
  f.outbox.close()
  await f.advance(20000)
  f.hub.outbox = new FeishuOutbox(
    f.store,
    () => 'feishu',
    () => true,
  )
  f.hub.recoverReply(job)
  await tick()
  assert.deepEqual(f.sent(), [['reply', group.id]])
  assert.equal(f.history().at(-1)?.delivery?.state, 'sent')
})

test('模型漏选、值无效或格式损坏时只普通回复，不补调、不把控制字段发进群', async (t) => {
  const f = setup(t)
  const results = [
    answer(undefined, '未选择'),
    answer({ thread: 'other' }, '无效'),
    { answer: '普通文本' },
    { answer: '{"action":"reply","replyMode":"thread","answer":"未完成' },
  ]
  let calls = 0
  f.hub.personal = async () => results[calls++]
  for (const [i] of results.entries()) {
    await f.hub.inbound(f.event('问候', { ...group, id: 'test-' + i }))
    await tick()
  }
  assert.equal(calls, results.length)
  assert.deepEqual(
    f.sent(),
    results.map((_, i) => ['reply', 'test-' + i]),
  )
  assert.deepEqual(
    f.log.slice(0, 3).map((r) => JSON.parse(r.body).text),
    ['未选择', '无效', '普通文本'],
  )
  assert.doesNotMatch(f.log[3].body, /replyMode|未完成/)
})

test('团队模型同一次请求选择话题，消息只保留答案', async (t) => {
  const f = setup(t)
  const systems: string[] = []
  const server = createServer(async (req, res) => {
    let data = ''
    for await (const chunk of req) data += chunk
    const body = JSON.parse(data)
    if (body.stream) systems.push(body.messages[0].content)
    res.setHeader('Content-Type', 'application/json')
    res.end(
      JSON.stringify({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              content: '一起跟进',
              tool_calls: [
                {
                  type: 'function',
                  id: 'r1',
                  function: { name: 'egri_reply', arguments: '{"replyMode":"thread"}' },
                },
              ],
            },
          },
        ],
      }),
    )
  })
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  f.hub.model = { name: 'local', url: 'http://127.0.0.1:' + addr.port, token: 'test' }
  f.hub.platformBots.feishu = f.hub.saveBot(f.owner, {
    id: '',
    name: '团队模型',
    backend: 'model',
    enabled: true,
    users: [],
    skills: [],
    prompt: '',
    rules: [{ platform: 'feishu', chat: group.chat, activity: 'mention', reply: 'auto' }],
  }).id
  await f.hub.inbound(f.event('继续定位', group))
  for (let i = 0; i < 100 && !f.sent().length; i++) await tick()
  assert.equal(systems.length, 1)
  assert.match(systems[0], /replyMode/)
  assert.deepEqual(f.sent(), [['thread', group.id]])
  assert.equal(f.history().at(-1)?.body, '一起跟进')
})

test('独立 Claude 执行端在同一次咨询中返回话题选择，展示记录不保留控制字段', async (t) => {
  const f = setup(t)
  const bot = f.hub.saveBot(f.owner, {
    id: '',
    name: '团队助手',
    backend: 'claude',
    enabled: true,
    users: [],
    skills: [],
    prompt: '',
    rules: [{ platform: 'feishu', chat: group.chat, activity: 'mention', reply: 'auto' }],
  })
  f.hub.platformBots.feishu = bot.id
  const worker = { host: 'bot', agents: ['claude' as const], projects: [] }
  await f.hub.claim('bot', worker)
  await f.hub.inbound(f.event('排查问题', group))
  const job = (await f.hub.claim('bot', worker))!
  assert.equal(job.idleOnly, true)
  assert.match(job.system!, /replyMode/)
  await f.advance(30000)
  assert.deepEqual(f.sent(), [['reply', group.id]])
  f.hub.finish(job.session, job.id, {
    answer: '先看日志',
    assistantCalls: { egri_reply: { replyMode: 'thread' } },
  })
  await tick()
  assert.deepEqual(f.sent(), [
    ['reply', group.id],
    ['patch', 'card-1'],
    ['thread', group.id],
  ])
  assert.doesNotMatch(f.log[1].body, /先看日志/)
  assert.match(f.log[2].body, /先看日志/)
  assert.equal(f.history().at(-1)?.body, '先看日志')
  assert.equal(await f.hub.claim('bot', worker), undefined)
})

test('团队问答断线期间连续完成两条短答，重连时各自回复原提问', async (t) => {
  const f = setup(t)
  const bot = f.hub.saveBot(f.owner, {
    id: '',
    name: '团队问答',
    backend: 'faq',
    enabled: true,
    users: [],
    skills: [],
    prompt: '',
    rules: [{ platform: 'feishu', chat: group.chat, activity: 'mention', reply: 'auto' }],
  })
  f.hub.platformBots.feishu = bot.id
  f.online(false)
  for (const id of ['one', 'two']) {
    await f.hub.inbound(f.event('问题 ' + id, { ...group, id }))
    await f.advance(260)
  }
  assert.equal(f.outbox.pending().length, 2)
  f.online(true)
  await tick()
  assert.deepEqual(f.sent(), [
    ['reply', 'one'],
    ['reply', 'two'],
  ])
  assert.equal(f.outbox.pending().length, 0)
})

test('等待回复时群被设为静默，不再开话题或发送结果', async (t) => {
  const f = setup(t)
  await f.hub.inbound(f.event('慢问题', group))
  await f.advance(9900)
  assert.deepEqual(f.sent(), [['reply', group.id]])
  const bot = f.store.bots.get(f.id)!
  f.hub.saveBot(f.owner, {
    ...bot,
    rules: [{ platform: 'feishu', chat: group.chat, activity: 'quiet', reply: 'auto' }],
  })
  await f.advance(500)
  f.complete(answer('thread', '迟到的结果'))
  await tick()
  assert.deepEqual(f.sent(), [['reply', group.id]])
  assert.doesNotMatch(f.log[0].body, /迟到的结果/)
  assert.equal(f.outbox.pending().length, 0)
})

test('单群固定回复方式优先，个人助手的私聊及群内主动参与保持各自的回复目标', async (t) => {
  const f = setup(t)
  const bot = f.store.bots.get(f.id)!
  f.hub.saveBot(f.owner, {
    ...bot,
    rules: [
      { platform: 'feishu', chat: 'chat-only', activity: 'mention', reply: 'chat' },
      { platform: 'feishu', chat: 'thread-only', activity: 'mention', reply: 'thread' },
    ],
  })
  const decisionPrompts: boolean[] = []
  f.hub.personal = async (job) => {
    decisionPrompts.push(!!job.system?.includes('replyMode'))
    return answer('thread', '答复')
  }
  await f.hub.inbound(f.event('问', { ...group, chat: 'chat-only' }))
  await tick()
  await f.hub.inbound(f.event('问', { ...group, id: 'question2', chat: 'thread-only' }))
  await tick()
  await f.hub.inbound(f.event('求助，帮忙看下', { ...group, id: 'question3', mention: false }))
  await tick()
  await f.hub.inbound(f.event('你好'))
  await tick()
  assert.deepEqual(f.sent(), [
    ['text', 'chat-only'],
    ['thread', 'question2'],
    ['thread', 'question3'],
    ['text', 'chat'],
  ])
  assert.deepEqual(decisionPrompts, [false, false, true, false])
})

test('群内仅所有者可改参与和引用模式，强制引用不能被模型升级成话题', async (t) => {
  const f = setup(t)
  const prompt = (text: string, fields: Partial<typeof group> = {}) =>
    f.event(text, { ...group, id: text === '排查问题' ? group.id : text, ...fields })
  assert.match(
    f.hub.receive(f.event('!引用回复', { ...group, id: 'denied', sender: 'visitor' }))!,
    /所有者/,
  )
  assert.match(f.hub.receive(prompt('!仅被提及'))!, /关|不主动|仅/)
  assert.match(f.hub.receive(prompt('!引用回复'))!, /引用/)
  assert.match(f.hub.receive(prompt('!群规则'))!, /本群例外.*引用/)
  await f.hub.inbound(prompt('排查问题'))
  f.complete(answer('thread', '请确认'))
  await tick()
  assert.deepEqual(f.sent(), [['reply', group.id]])
})

test('群答复入库与分段前隐藏目录，旧版已分段的私密结果不按原文补发', async (t) => {
  const f = setup(t)
  const root = '/home/someone/project'
  f.hub.personalRoots = [root]
  f.online(false)
  await f.hub.inbound(f.event('代码在哪', group))
  const original = '见 ' + root + '/a.ts:13'
  f.complete(answer('chat', original))
  await tick()
  const [job] = f.outbox.pending()
  assert.ok(job.kind === 'reply')
  assert.equal(job.text, '见 project/a.ts:13')
  assert.equal(f.history().at(-1)?.body, job.text)
  f.outbox.close()
  await f.advance(20000)
  f.hub.outbox = new FeishuOutbox(
    f.store,
    () => 'feishu',
    () => true,
  )
  f.hub.recoverReply({ ...job, text: original, parts: ['见 /home/', 'someone/project/a.ts:13'], part: 1 })
  await tick()
  assert.deepEqual(f.sent(), [])
  assert.equal(f.history().at(-1)?.delivery?.state, 'skipped')
})
