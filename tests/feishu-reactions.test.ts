import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { Client, LoggerLevel } from '@larksuiteoapi/node-sdk'
import { reactToMessage } from '../server/feishu-reactions.ts'
import { fixture } from './feishu-fixture.ts'

test('真实飞书 SDK 按原消息 ID 构造请求，删除时只使用本轮返回的表情 ID', async () => {
  const requests: unknown[] = []
  type Transport = NonNullable<ConstructorParameters<typeof Client>[0]['httpInstance']>
  const domain = 'https://egri-test.invalid'
  const client = new Client({
    appId: 'test-app',
    appSecret: 'test-only',
    domain,
    loggerLevel: LoggerLevel.fatal,
    httpInstance: {
      async post() {
        return { code: 0, tenant_access_token: 'local-test-only', expire: 7200 }
      },
      async request({
        method,
        url,
        data,
      }: {
        method: string
        url: string
        data: { reaction_type?: { emoji_type: string } }
      }) {
        requests.push([method, url, data?.reaction_type?.emoji_type])
        return { code: 0, data: { reaction_id: 'reaction-1' } }
      },
    } as unknown as Transport,
  })
  const receipt = reactToMessage(client.im.messageReaction, new AbortController().signal, 'om_123')
  receipt.settle(() => true)
  receipt.settle(() => true)
  await tick()
  const path = domain + '/open-apis/im/v1/messages/om_123/reactions'
  assert.deepEqual(requests, [
    ['POST', path, 'GoGoGo'],
    ['DELETE', path + '/reaction-1', undefined],
    ['POST', path, 'DONE'],
  ])
})

test('等待移除表情期间切换应用或失去授权，不向原消息追加完成表情', async () => {
  for (const revoke of ['app', 'member']) {
    const controller = new AbortController()
    const created: string[] = []
    let release!: () => void
    let allowed = true
    const wait = new Promise<void>((resolve) => {
      release = resolve
    })
    const reaction = reactToMessage(
      {
        async create(req) {
          created.push(req!.data.reaction_type.emoji_type)
          return { data: { reaction_id: 'rid' } }
        },
        async delete() {
          await wait
          return { code: 0 }
        },
      },
      controller.signal,
      'om_child',
    )
    reaction.settle(() => allowed)
    await tick()
    if (revoke === 'app') controller.abort()
    else allowed = false
    release()
    await tick()
    assert.deepEqual(created, ['GoGoGo'])
  }
})

function withReactions(t: TestContext, opts: { pending?: Promise<void>; denied?: boolean } = {}) {
  const calls: string[] = []
  const ctx = fixture(t, {
    reactions: {
      async create(req) {
        const id = req!.path.message_id
        const emoji = req!.data.reaction_type.emoji_type
        calls.push(emoji + ' ' + id)
        if (opts.denied) return { code: 99991672 }
        await opts.pending
        return { data: { reaction_id: 'rid-' + id } }
      },
      async delete(req) {
        calls.push('remove ' + req!.path.message_id + ' ' + req!.path.reaction_id)
        return { code: 0 }
      },
    },
  })
  return { ...ctx, calls }
}

test('原消息立即收到处理表情，投递全部正文后才替换为完成，重复事件和状态指令不加表情', async (t) => {
  const { hub, event, advance, complete, calls, log, send } = withReactions(t)
  const hello = event('你好', { id: 'om_hi' })
  let release!: () => void
  const sent = new Promise<void>((resolve) => {
    release = resolve
  })
  hub.send = async (l, text) => {
    await sent
    await send(l, text)
  }
  await hub.dispatch(hello)
  await hub.dispatch(hello)
  await hub.dispatch(event('!status'))
  await advance(3000)
  assert.deepEqual(calls, ['GoGoGo om_hi'])
  assert.equal(log.length, 0)
  complete({ answer: '你好呀' })
  await tick()
  assert.deepEqual(calls, ['GoGoGo om_hi'])
  release()
  await tick()
  assert.deepEqual(
    log.map((m) => m.action),
    ['text'],
  )
  assert.deepEqual(calls, ['GoGoGo om_hi', 'remove om_hi rid-om_hi', 'DONE om_hi'])
})

test('自动模式的群内短答保留原消息的处理和完成表情，不发话题卡', async (t) => {
  const { hub, event, advance, complete, calls, log } = withReactions(t)
  hub.readGroup = async () => []
  await hub.inbound(event('问题', { group: true, mention: true, chat: 'team', id: 'om_fast' }))
  // Let the asynchronous reaction receipt arrive before advancing the clock.
  await tick()
  await advance(1500)
  assert.deepEqual(calls, ['GoGoGo om_fast'])
  assert.deepEqual(log, [])
  complete({ answer: '短答' })
  await tick()
  assert.deepEqual(calls, ['GoGoGo om_fast', 'remove om_fast rid-om_fast', 'DONE om_fast'])
  assert.deepEqual(
    log.map(({ action, target }) => [action, target]),
    [['reply', 'om_fast']],
  )
})

test('群里只给已接收的原消息加表情，话题根只用于回复，静默消息与无权用户不触发', async (t) => {
  const { hub, event, owner, calls, log, advance } = withReactions(t)
  const { id } = hub.saveBot(owner, {
    id: '',
    name: '群助手',
    enabled: true,
    backend: 'faq',
    users: [],
    skills: [],
    prompt: '',
    rules: [{ platform: 'feishu', chat: 'team', activity: 'mention', reply: 'thread' }],
  })
  hub.platformBots.feishu = id
  const group = { group: true, chat: 'team', root: 'om_root' }
  await hub.dispatch(event('静默', group))
  await hub.dispatch(event('无权', { ...group, mention: true, sender: 'other' }))
  await hub.dispatch(event('提问', { ...group, mention: true, id: 'om_child' }))
  await advance(260)
  assert.deepEqual(calls, ['GoGoGo om_child', 'remove om_child rid-om_child', 'DONE om_child'])
  assert.equal(log[0].target, 'om_root')
})

for (const denied of [false, true])
  test(denied ? '未授权表情时半秒回退卡片且正常作答' : '表情已显示，慢咨询到十秒再发进度卡', async (t) => {
    const { hub, event, advance, complete, calls, log } = withReactions(t, { denied })
    await hub.dispatch(event('问题', { id: 'om_q' }))
    await tick()
    await advance(500)
    assert.equal(log.length, denied ? 1 : 0)
    if (!denied) await advance(9500)
    assert.equal(log[0].action, 'interactive')
    complete({ answer: '结果' })
    await tick()
    assert.match(log.at(-1)!.body, /已完成.*结果/)
    assert.equal(calls.includes('DONE om_q'), !denied)
  })

test('答复早于表情接口返回时不阻塞，收到迟到的 ID 后依序替换', async (t) => {
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  const { hub, event, complete, calls, log } = withReactions(t, { pending })
  await hub.dispatch(event('你好', { id: 'om_fast' }))
  complete({ answer: '回答' })
  await tick()
  assert.equal(log[0].action, 'text')
  assert.equal(calls.length, 1)
  release()
  await tick()
  assert.deepEqual(calls, ['GoGoGo om_fast', 'remove om_fast rid-om_fast', 'DONE om_fast'])
})

for (const action of ['error', 'stop', 'draft', 'unlink', 'delivery'] as const)
  test('处理表情在 ' + action + ' 后清除，不显示完成', async (t) => {
    const { hub, owner, store, id, event, complete, calls } = withReactions(t)
    await hub.dispatch(event('问题', { id: 'om_1' }))
    if (action === 'stop') await hub.dispatch(event('!stop'))
    if (action === 'draft') hub.saveBot(owner, { ...store.bots.get(id)!, policy: 'draft' })
    if (action === 'unlink') await hub.dispatch(event('!leave'))
    if (action === 'delivery')
      hub.send = async () => {
        throw Error('发送失败')
      }
    complete(action === 'error' ? { error: '内部详情' } : { answer: '答复' })
    await tick()
    assert.deepEqual(calls, ['GoGoGo om_1', 'remove om_1 rid-om_1'])
  })
