import { test } from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as tick, setTimeout as sleep } from 'node:timers/promises'
import { Hub } from '../server/hub.ts'
import { Store, profile, secret, key } from '../server/store.ts'
import { appFor } from '../server/app.ts'
import { feishuMessages } from '../server/feishu-messages.ts'
import type { Connector } from '../server/platforms.ts'
import type { Bot, Platform, Snapshot, Source } from '../shared.ts'

const credentials = { identity: 'sample-app-' + key(), secret: secret() }
const incoming = (text: string, fields: Partial<Source> = {}): Source => ({
  text,
  platform: 'feishu',
  id: key(),
  chat: 'private',
  group: false,
  sender: 'owner',
  mention: false,
  ...fields,
})
async function fixture(t: TestContext, env: NodeJS.ProcessEnv = {}, adapter?: Connector) {
  const directory = mkdtempSync(join(tmpdir(), 'egri-channels-'))
  const adminKey = secret()
  const sent: { p: Platform; text: string }[] = []
  const calls: {
    p: Platform
    receive: Parameters<Connector>[2]
    status: Parameters<Connector>[3]
    signal: AbortSignal
  }[] = []
  const open: Connector =
    adapter ??
    (async (p, c, receive, status, signal) => {
      calls.push({ p, receive, status, signal })
      status('online')
      return async (_, text) => {
        sent.push({ p, text })
      }
    })
  async function boot() {
    const store = new Store(join(directory, 'egri.sqlite'), adminKey)
    const hub = new Hub(store)
    const app = appFor(hub, { connections: { directory, env, open } })
    await app.ready()
    await tick()
    const cookies = { egri: store.ticket('admin') }
    const state = async (c = cookies) =>
      (await app.inject({ url: '/api/state', cookies: c })).json() as Snapshot
    const config = async (p: Platform = 'feishu') => (await state()).connections![p]
    const post = async (payload: object, p: Platform = 'feishu', c = cookies) =>
      app.inject({
        url: '/api/platform',
        method: 'POST',
        cookies: c,
        payload: { platform: p, revision: (await config(p)).revision, ...payload },
      })
    const close = async () => {
      await app.close()
      store.db.close()
    }
    return { store, hub, app, config, state, post, close }
  }
  let current = await boot()
  t.after(async () => {
    await current.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const restart = async () => {
    await current.close()
    current = await boot()
    return current
  }
  const owner = profile(current.store.accounts.get('admin')!)
  owner.ids = { feishu: 'owner' }
  current.hub.saveMember(owner, owner)
  const member = current.hub.saveMember(owner, {
    id: '',
    role: 'member',
    enabled: true,
    name: '普通成员',
    ids: { feishu: 'guest' },
  }).id
  const make = (name: string, fields: Partial<Bot> = {}) =>
    current.hub.saveBot(owner, {
      id: '',
      enabled: true,
      backend: 'faq',
      name,
      prompt: '',
      users: [],
      rules: [],
      skills: [{ name: '问', content: name + '回答' }],
      ...fields,
    }).id
  const bot = make('助手')
  const save = { op: 'save', bot, credentials, enabled: true }
  return { ...current, owner, member, make, bot, save, restart, calls, sent, directory }
}

test('表情权限缺失只提示工作台所有者，普通回复仍发送，权限恢复后提示消失', async (t) => {
  let denied = true
  const sent: string[] = []
  const { hub, post, save, config, state, store, member } = await fixture(
    t,
    {},
    async (_p, _c, _recv, status, signal) => {
      status('online')
      return feishuMessages(
        {
          async create(req) {
            sent.push(req!.data.content)
            return { data: { message_id: key() } }
          },
          async reply() {
            throw Error('unexpected thread')
          },
          async patch() {
            return { code: 0 }
          },
        },
        signal,
        {
          async create() {
            if (denied) throw Error('SDK diagnostic')
            return { data: { reaction_id: key() } }
          },
          async delete() {
            return { code: 0 }
          },
        },
      )
    },
  )
  hub.personal = async () => ({ answer: '正常答复' })
  await post({ ...save, bot: undefined, preset: { backend: 'personal', policy: 'auto', prompt: '' } })
  await tick()
  await hub.dispatch(incoming('你好'))
  await tick()
  assert.equal((await config()).reactionFailed, true)
  assert.equal((await state({ egri: store.ticket(member) })).connections, undefined)
  assert.doesNotMatch(JSON.stringify(await state()), /SDK diagnostic/)
  denied = false
  await hub.dispatch(incoming('再次提问'))
  await tick()
  assert.equal((await config()).reactionFailed, undefined)
  assert.deepEqual(
    sent.map((row) => JSON.parse(row).text),
    ['正常答复', '正常答复'],
  )
})

test('工作台所有者管理连接，无凭据回显，保存与连接分离，重启恢复，断开不重连', async (t) => {
  const { state, post, store, save, member, directory, calls, config, restart } = await fixture(t)
  const guest = { egri: store.ticket(member) }
  assert.equal((await state(guest)).connections, undefined)
  assert.equal((await post(save, 'feishu', guest)).statusCode, 403)
  assert.equal((await post({ ...save, bot: 'missing' })).statusCode, 400)
  assert.equal((await post({ ...save, credentials: undefined })).statusCode, 400)
  assert.equal((await post({ ...save, credentials: { identity: 'incomplete' } })).statusCode, 400)
  const revision = (await config()).revision
  const response = await post({ ...save, enabled: false })
  assert.equal(response.statusCode, 200)
  assert.equal(calls.length, 0)
  assert.equal((await post({ ...save, revision })).statusCode, 409)
  const db = JSON.stringify(store.db.prepare('SELECT * FROM platform_connections').all())
  for (const value of Object.values(credentials)) {
    assert.ok(![db, response.body, JSON.stringify(await state())].some((x) => x.includes(value)))
  }
  assert.equal(statSync(join(directory, 'platform.key')).mode & 0o777, 0o600)
  assert.equal((await post({ ...save, credentials: undefined })).statusCode, 200)
  await tick()
  assert.equal((await state()).platforms.feishu, 'online')
  const next = await restart()
  assert.equal(calls.length, 2)
  assert.ok(calls[0].signal.aborted)
  assert.equal((await next.config()).bot, save.bot)
  assert.equal((await next.post({ op: 'disconnect' })).statusCode, 200)
  assert.ok(calls[1].signal.aborted)
  calls[1].status('online')
  calls[1].receive(incoming('问题'))
  const last = await restart()
  assert.equal((await last.config()).enabled, false)
  assert.equal((await last.state()).platforms.feishu, 'offline')
  assert.equal(last.store.sessions.all().length, 0)
  assert.equal(calls.length, 2)
})

test('平台绑定指定机器人，授权后直接私聊并去重，群聊仍须群规则，禁止跨机器人切换', async (t) => {
  const { hub, store, save, make, owner, member, calls, sent, post, bot } = await fixture(t)
  const other = make('其他', {
    users: [member],
    rules: [{ platform: 'feishu', chat: 'staff', activity: 'mention', reply: 'chat' }],
  })
  const old = hub.create(owner, { bot: other })
  assert.equal((await post(save)).statusCode, 200)
  await tick()
  for (const call of calls) {
    const msg = incoming('问题', { platform: call.p, id: 'one' })
    call.receive(msg)
    call.receive(msg)
  }
  await sleep(330)
  assert.deepEqual(sent.map((s) => s.p).sort(), ['feishu'])
  assert.ok(sent.every((s) => s.text === '助手回答'))
  assert.equal(store.sessions.all().length, 2)
  assert.doesNotMatch(String(await hub.dispatch(incoming('!list'))), new RegExp(other))
  await assert.rejects(hub.dispatch(incoming('!bot ' + other)), /其他智能体/)
  await assert.rejects(hub.dispatch(incoming('!use ' + old.id)), /其他智能体/)
  await assert.rejects(hub.dispatch(incoming('问题', { sender: 'guest', chat: 'guest' })), /权限/)
  assert.match(
    String(await hub.dispatch(incoming('问题', { group: true, mention: true, chat: 'staff' }))),
    /未配置/,
  )
  await assert.rejects(
    hub.dispatch(
      incoming('!egri ' + other + ' mention chat', { group: true, mention: true, chat: 'staff' }),
    ),
    /其他智能体/,
  )
  await hub.dispatch(
    incoming('!egri ' + bot + ' mention chat', { group: true, mention: true, chat: 'staff' }),
  )
  await hub.dispatch(incoming('问题', { group: true, mention: true, chat: 'staff' }))
  await hub.dispatch(incoming('继续问'))
  await sleep(320)
  assert.equal(store.sessions.all().length, 3)
  assert.equal(sent.length, 3)
  assert.ok(
    store.sessions
      .all()
      .filter((s) => s.links.length)
      .every((s) => s.bot === bot),
  )
})

test('团队默认规则只作用于已接入的智能体，保留成员授权、触发词和静默例外，重启不丢失', async (t) => {
  const { hub, owner, member, post, save, store, make, sent, restart } = await fixture(t)
  const target = make('团队助手', {
    defaultGroupRule: { activity: 'keyword', keywords: '部署', reply: 'thread' },
    rules: [{ platform: 'feishu', chat: 'muted', activity: 'quiet', reply: 'chat' }],
  })
  const bot = store.bots.get(target)!
  const ask = (text: string, chat = 'new', sender = 'owner') =>
    incoming(text, { group: true, mention: true, chat, sender, root: 'root' })
  assert.throws(
    () =>
      hub.saveBot(owner, {
        ...bot,
        defaultGroupRule: { activity: 'keyword', reply: 'thread', keywords: ' , ' },
      }),
    /关键词/,
  )
  assert.match(String(await hub.dispatch(ask('部署问题'))), /未配置/)
  assert.equal((await post({ ...save, bot: target })).statusCode, 200)
  assert.match(String(await hub.dispatch(ask('部署问题', 'new', 'guest'))), /没有使用权限/)
  hub.saveBot(owner, { ...bot, users: [member] })
  assert.equal(hub.view(profile(store.accounts.get(member)!)).bots[0].defaultGroupRule, undefined)
  await hub.dispatch(ask('部署问题', 'muted', 'guest'))
  await hub.dispatch(ask('无需回应', 'new', 'guest'))
  assert.equal(store.sessions.all().length, 0)
  await hub.dispatch(ask('部署问题', 'new', 'guest'))
  await sleep(320)
  const [s] = store.sessions.all()
  assert.equal(s.owner, member)
  assert.equal(s.links[0]?.thread, 'root')
  assert.deepEqual(
    sent.map((row) => row.text),
    ['团队助手回答'],
  )
  const reboot = await restart()
  assert.deepEqual(reboot.store.bots.get(target)?.defaultGroupRule, bot.defaultGroupRule)
  await reboot.hub.dispatch(ask('部署问题', 'next', 'guest'))
  await sleep(320)
  assert.equal(reboot.store.sessions.all().length, 2)
  assert.equal(sent.length, 2)
})

test('改绑清理旧机器人同步，隔离迟到回调与答复，平台回复策略仍生效', async (t) => {
  const { post, store, save, make, hub, sent, calls, owner } = await fixture(t)
  const replacement = make('新助手', { policy: 'draft' })
  await post(save)
  await tick()
  calls[0].receive(incoming('问题'))
  await tick()
  await post({ ...save, bot: replacement, credentials: undefined })
  await tick()
  calls[0].receive(incoming('旧消息'))
  calls[0].status('error')
  assert.equal(hub.platforms.feishu, 'online')
  calls[1].receive(incoming('新问题'))
  await sleep(320)
  const rows = store.sessions.all()
  assert.equal(rows.length, 2)
  assert.equal(rows.find((s) => s.bot === save.bot)!.links.length, 0)
  const s = rows.find((s) => s.bot === replacement)!
  assert.equal(store.history(s.id).at(-1)?.draft, true)
  assert.equal(sent.length, 0)
  hub.saveBot(owner, { ...store.bots.get(replacement)!, policy: 'paused' })
  await hub.dispatch(incoming('暂停后'))
  assert.equal(store.history(s.id).length, 2)
})

test('旧部署首次由页面接管，移除后不再从环境重连，也不沿用原账号和私聊', async (t) => {
  const { calls, save, config, post, restart, store, hub, owner, bot } = await fixture(t, {
    FEISHU_APP_ID: credentials.identity,
    FEISHU_APP_SECRET: credentials.secret,
  })
  assert.equal((await config()).origin, 'environment')
  assert.equal((await post({ ...save, credentials: undefined })).statusCode, 200)
  assert.equal((await config()).origin, 'page')
  const s = hub.create(owner, { bot })
  hub.bind(s, { platform: 'feishu', chat: 'private' })
  assert.equal(
    (await post({ ...save, credentials: { identity: 'another', secret: secret() } })).statusCode,
    409,
  )
  assert.equal((await post({ op: 'remove' })).statusCode, 400)
  assert.equal((await post({ op: 'remove', confirm: true })).statusCode, 200)
  assert.equal(store.sessions.get(s.id)?.links.length, 0)
  assert.equal(store.accounts.get('admin')?.ids.feishu, undefined)
  const n = calls.length
  const next = await restart()
  assert.equal(calls.length, n)
  assert.equal((await next.config()).origin, 'empty')
})

test('SDK 建连失败与加密密钥丢失仅展示状态，不回传错误原文，不降级为环境配置', async (t) => {
  const { post, save, directory, state, restart } = await fixture(t, {}, async () => {
    throw Error(credentials.secret)
  })
  await post(save)
  await tick()
  const snapshot = await state()
  assert.equal(snapshot.platforms.feishu, 'error')
  assert.ok(!JSON.stringify(snapshot).includes(credentials.secret))
  unlinkSync(join(directory, 'platform.key'))
  const next = await restart()
  assert.equal((await next.config()).unreadable, true)
  assert.equal((await next.post(save)).statusCode, 409)
  assert.equal((await next.state()).platforms.feishu, 'error')
})

test('演示环境没有真实配置入口', async (t) => {
  const store = new Store(':memory:', secret())
  const app = appFor(new Hub(store, true), { connections: { directory: tmpdir() } })
  t.after(async () => {
    await app.close()
    store.db.close()
  })
  assert.equal((await app.inject({ url: '/api/state' })).json().connections, undefined)
  assert.equal((await app.inject({ method: 'POST', url: '/api/platform', payload: {} })).statusCode, 404)
})

test('接入时直接选择 Agent，保存指令、授权与来信来源，无需另建机器人', async (t) => {
  const { hub, post, save, store, sent, restart } = await fixture(t)
  const preset = { backend: 'personal', policy: 'auto', prompt: '按工单回复' }
  const direct = { ...save, bot: undefined, preset }
  assert.equal((await post({ ...save, preset })).statusCode, 400)
  assert.equal((await post({ ...save, bot: undefined })).statusCode, 400)
  assert.equal((await post(direct)).statusCode, 409)
  const jobs: string[] = []
  hub.personal = async (job) => {
    jobs.push(job.system || '')
    return { answer: '回执' }
  }
  assert.equal((await post({ ...direct, credentials: undefined })).statusCode, 400)
  assert.equal(store.bots.all().length, 1)
  assert.equal((await post(direct)).statusCode, 200)
  const id = hub.platformBots.feishu!
  assert.equal(store.bots.get(id)?.backend, 'personal')
  assert.equal(store.bots.get(id)?.prompt, preset.prompt)
  assert.equal(store.bots.all().length, 2)
  await assert.rejects(hub.dispatch(incoming('咨询', { sender: 'guest', chat: 'other' })), /权限/)
  await hub.dispatch(incoming('咨询'))
  await tick()
  assert.equal(jobs.length, 1)
  assert.equal(jobs[0].split('\n\n')[0], preset.prompt)
  assert.match(jobs[0], /普通私聊，无法打开链接.*编程会话/)
  assert.deepEqual(sent, [{ p: 'feishu', text: '回执' }])
  const s = store.sessions.all()[0]
  assert.equal(s.inbox, 'feishu')
  assert.throws(() => hub.post(s, '网页试用'), /原办公平台/)
  const reboot = await restart()
  assert.equal(reboot.hub.platformBots.feishu, id)
  assert.equal(reboot.store.bots.all().length, 2)
  assert.equal(reboot.store.sessions.get(s.id)?.inbox, 'feishu')
  assert.deepEqual(reboot.store.history(s.id).at(-1)?.delivery, { platform: 'feishu', state: 'sent' })
})

test('飞书原私聊解绑后，不把在途答复发往新私聊', async (t) => {
  const { hub, post, save, store, sent, owner } = await fixture(t)
  await post(save)
  const s = hub.create(owner, { bot: save.bot })
  hub.bind(s, { platform: 'feishu', chat: 'private' })
  await hub.dispatch(incoming('问题'))
  await sleep(330)
  assert.deepEqual(sent, [{ p: 'feishu', text: '助手回答' }])
  assert.deepEqual(store.history(s.id).at(-1)?.delivery, { platform: 'feishu', state: 'sent' })
  await hub.dispatch(incoming('问题二'))
  await hub.dispatch(incoming('!leave'))
  hub.bind(store.sessions.get(s.id)!, { platform: 'feishu', chat: 'other' })
  await sleep(330)
  assert.equal(sent.length, 1)
  assert.deepEqual(store.history(s.id).at(-1)?.delivery, { platform: 'feishu', state: 'skipped' })
})

test('只允许飞书接入，不恢复未支持的旧接入或公开账号和关联', async (t) => {
  const { post, save, store, owner, restart, calls } = await fixture(t)
  const other = 'retired'
  assert.equal((await post({ ...save, platform: other })).statusCode, 400)
  store.db
    .prepare('insert into platform_connections(id,json) values(?,?)')
    .run(other, JSON.stringify({ id: other, enabled: true, sealed: 'obsolete' }))
  store.db
    .prepare("UPDATE accounts SET json=json_set(json,'$.ids.retired','retired-user') WHERE id=?")
    .run(owner.id)
  const next = await restart()
  const snapshot = await next.state()
  assert.deepEqual(Object.keys(snapshot.connections!), ['feishu'])
  assert.deepEqual(Object.keys(snapshot.platforms), ['feishu'])
  assert.deepEqual(snapshot.me.ids, { feishu: 'owner' })
  assert.equal(calls.length, 0)
  assert.ok(next.store.db.prepare('select id from platform_connections where id=?').get(other))
  assert.equal(
    await next.hub.dispatch({ ...incoming('!id'), platform: other } as unknown as Source),
    undefined,
  )
})

test('群聊回复保留原话题，发送失败和重启时仍在发送的消息不会冒充成功或自动重发', async (t) => {
  const { hub, post, save, store, make, restart, sent } = await fixture(t)
  const bot = make('群助手', {
    rules: [{ platform: 'feishu', chat: 'team', activity: 'mention', reply: 'thread' }],
  })
  await post({ ...save, bot })
  const targets: Parameters<typeof hub.send>[0][] = []
  hub.send = async (to) => {
    targets.push(to)
    throw new Error('发送失败')
  }
  const event = incoming('问题', { chat: 'team', group: true, mention: true, root: 'original' })
  await hub.dispatch(event)
  await sleep(330)
  assert.deepEqual(targets, [{ platform: 'feishu', chat: 'team', group: true, thread: 'original' }])
  const s = store.sessions.all()[0]
  assert.equal(s.inbox, 'feishu')
  assert.deepEqual(store.history(s.id).at(-1)?.delivery, { platform: 'feishu', state: 'failed' })
  store.add(s.id, { role: 'assistant', body: '待定', delivery: { platform: 'feishu', state: 'sending' } })
  const reboot = await restart()
  assert.equal(reboot.store.history(s.id).at(-1)?.delivery?.state, 'unknown')
  assert.deepEqual(sent, [])
})

test('执行错误仅保留在工作台，私聊自动回复和查询均不发送内部错误', async (t) => {
  const { hub, post, save, store, sent } = await fixture(t)
  hub.personal = async () => ({ error: '内部故障详情' })
  await post({ ...save, bot: undefined, preset: { backend: 'personal', policy: 'auto', prompt: '' } })
  await hub.dispatch(incoming('咨询'))
  await tick()
  const s = store.sessions.all()[0]
  const m = store.history(s.id).at(-1)!
  assert.equal(m.body, '内部故障详情')
  assert.equal(m.delivery?.state, 'skipped')
  assert.deepEqual(sent, [])
  assert.doesNotMatch(String(await hub.dispatch(incoming('!history'))), /内部故障详情/)
  assert.doesNotMatch(String(await hub.dispatch(incoming('!use ' + s.id))), /内部故障详情/)
})

test('从接入卡片绑定本人，仅所有者能添加空缺账号，不替换他人身份，不重连应用', async (t) => {
  const { hub, owner, store, member, save, post, config, calls, state } = await fixture(t)
  delete owner.ids.feishu
  hub.saveMember(owner, owner)
  const bind = { op: 'bindSelf', accountId: 'my-account' }
  const stale = (await config()).revision
  assert.equal((await post(bind)).statusCode, 409)
  await post(save)
  await tick()
  assert.equal((await post({ ...bind, revision: stale })).statusCode, 409)
  assert.equal((await post(bind, 'feishu', { egri: store.ticket(member) })).statusCode, 403)
  assert.equal((await post({ ...bind, accountId: 'guest' })).statusCode, 400)
  assert.equal((await post({ ...bind, accountId: ' ' })).statusCode, 400)
  assert.equal((await post(bind)).statusCode, 200)
  assert.equal((await post({ ...bind, accountId: 'replace' })).statusCode, 409)
  assert.deepEqual((await state()).me.ids, { feishu: 'my-account' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].signal.aborted, false)
})

test('未授权私聊区分所有者绑定和成员授权，群里只提示私聊，不自动授权或调用智能体', async (t) => {
  const { hub, post, save, store } = await fixture(t)
  await post(save)
  const stranger = { sender: 'visitor', chat: 'visitor-chat' }
  const reply = String(await hub.dispatch(incoming('你好', stranger)))
  assert.match(reply, /!id/)
  assert.match(reply, /平台接入 → 绑定我的飞书账号/)
  assert.match(reply, /其他成员请联系管理员/)
  assert.equal(await hub.dispatch(incoming('你好', { ...stranger, group: true })), undefined)
  const mention = String(await hub.dispatch(incoming('你好', { ...stranger, group: true, mention: true })))
  assert.match(mention, /私聊/)
  assert.doesNotMatch(mention, /visitor|绑定我的/)
  assert.equal(
    store.accounts.all().some((m) => m.ids.feishu === 'visitor'),
    false,
  )
  assert.equal(store.sessions.all().length, 0)
})

const switchApp = {
  op: 'replaceFeishu',
  confirm: true,
  credentials: { identity: 'another-' + key(), secret: secret() },
}

test('更换飞书应用要求所有者明确确认，校验失败仍使用原应用，更新同一应用密钥不解绑', async (t) => {
  const { post, config, store, save, member, owner, hub, bot, calls } = await fixture(t)
  assert.equal((await post(switchApp)).statusCode, 409)
  await post(save)
  const s = hub.create(owner, { bot })
  hub.bind(s, { platform: 'feishu', chat: 'private' })
  const prior = await config()
  assert.equal((await post(switchApp, 'feishu', { egri: store.ticket(member) })).statusCode, 403)
  assert.equal((await post({ ...switchApp, platform: 'retired' })).statusCode, 400)
  assert.equal((await post({ ...switchApp, confirm: false })).statusCode, 400)
  assert.equal((await post({ ...switchApp, credentials: { identity: 'new' } })).statusCode, 400)
  assert.equal((await post({ ...switchApp, credentials })).statusCode, 409)
  const invalid = await post({ ...save, credentials: switchApp.credentials })
  assert.equal(invalid.statusCode, 409)
  assert.match(invalid.json().error, /更换飞书应用/)
  assert.deepEqual(await config(), prior)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].signal.aborted, false)
  assert.equal((await post({ ...save, credentials: { ...credentials, secret: secret() } })).statusCode, 200)
  assert.equal(store.accounts.get('admin')?.ids.feishu, 'owner')
  assert.equal(store.sessions.get(s.id)?.links.length, 1)
})

test('先验证飞书新连接再切换，验证中的事件和原应用迟到消息不投递，重启仅连接新应用', async (t) => {
  const opened: Parameters<Connector>[] = []
  let started!: () => void
  const verifying = new Promise<void>((resolve) => {
    started = resolve
  })
  const delivered: string[] = []
  const { post, save, owner, hub, store, bot, member, config, restart } = await fixture(
    t,
    {},
    async (...args) => {
      opened.push(args)
      if (opened.length !== 2) args[3]('online')
      else started()
      return async () => {
        delivered.push(args[1].identity)
      }
    },
  )
  await post(save)
  await tick()
  const s = hub.create(owner, { bot })
  hub.bind(s, { platform: 'feishu', chat: 'private' })
  const prior = await config()
  const replacing = post(switchApp)
  await verifying
  assert.equal(opened.length, 2)
  const [old, next] = opened
  assert.equal(old[4].aborted, false)
  assert.deepEqual(await config(), prior)
  next[2](incoming('!id'))
  await tick()
  assert.deepEqual(delivered, [])
  old[2](incoming('!id'))
  await tick()
  assert.deepEqual(delivered, [credentials.identity])
  assert.equal((await post(switchApp)).statusCode, 409)
  await hub.dispatch(incoming('问题'))
  next[3]('online')
  assert.equal((await replacing).statusCode, 200)
  assert.equal(old[4].aborted, true)
  assert.equal(next[4].aborted, false)
  assert.equal(hub.platformBots.feishu, bot)
  assert.equal(store.accounts.get('admin')?.ids.feishu, undefined)
  assert.equal(store.accounts.get(member)?.ids.feishu, undefined)
  assert.deepEqual(
    store.sessions.get(s.id)?.links.map((l) => l.platform),
    [],
  )
  old[2](incoming('!id'))
  old[3]('error')
  next[2](incoming('!id'))
  await sleep(320)
  assert.equal(hub.platforms.feishu, 'online')
  assert.deepEqual(delivered, [credentials.identity, switchApp.credentials.identity])
  assert.equal(store.history(s.id).at(-1)?.delivery?.state, 'skipped')
  const current = await config()
  assert.notEqual(current.revision, prior.revision)
  assert.equal(current.bot, bot)
  assert.equal(current.enabled, true)
  assert.equal((await post({ ...switchApp, revision: prior.revision })).statusCode, 409)
  const reboot = await restart()
  assert.deepEqual(await reboot.config(), current)
  assert.equal(reboot.store.history(s.id).length, 2)
  const apps = opened.filter((a) => a[0] === 'feishu')
  assert.equal(apps.length, 3)
  assert.equal(apps.at(-1)?.[1].identity, switchApp.credentials.identity)
  const view = JSON.stringify(await reboot.state())
  assert.ok(!view.includes(switchApp.credentials.identity) && !view.includes(switchApp.credentials.secret))
})

test('飞书验证报错时清理新连接，原配置和成员关系保持不变，迟到的成功不覆盖新设置', async (t) => {
  const opened: Parameters<Connector>[] = []
  let started!: () => void
  const verifying = new Promise<void>((resolve) => {
    started = resolve
  })
  const { post, save, store, config, hub } = await fixture(t, {}, async (...args) => {
    opened.push(args)
    if (opened.length === 1) args[3]('online')
    if (opened.length === 2) throw Error(args[1].secret)
    if (opened.length === 3) args[3]('error')
    if (opened.length === 4) started()
    return async () => {}
  })
  await post(save)
  await tick()
  const prior = await config()
  for (let i = 1; i <= 2; i++) {
    const response = await post(switchApp)
    assert.equal(response.statusCode, 409)
    assert.ok(!response.body.includes(switchApp.credentials.secret))
    assert.equal(opened[i][4].aborted, true)
    assert.equal(opened[0][4].aborted, false)
    assert.deepEqual(await config(), prior)
    assert.equal(store.accounts.get('admin')?.ids.feishu, 'owner')
    assert.equal(hub.platforms.feishu, 'online')
  }
  const replacing = post(switchApp)
  await verifying
  await post({ op: 'disconnect' })
  opened[3][3]('online')
  assert.equal((await replacing).statusCode, 409)
  assert.equal(opened[3][4].aborted, true)
  assert.equal(hub.platforms.feishu, 'offline')
  assert.equal((await config()).enabled, false)
  assert.equal(store.accounts.get('admin')?.ids.feishu, 'owner')
})

for (const [format, answer] of [
  ['纯文本', '原'.repeat(3000) + '尾部'],
  ['代码', '```js\n' + 'const a=1;\n'.repeat(400) + '```'],
])
  test('飞书长回复已确认的分段不重发，重开 SQLite 后从同一 UUID 继续 · ' + format, async (t) => {
    const attempts: { text: string; uuid?: string }[] = []
    const f = await fixture(t, {}, async (_p, _c, _receive, status) => {
      status('online')
      return async (_to, text, uuid) => {
        attempts.push({ text, uuid })
        if (attempts.length === 2) throw Object.assign(Error('network'), { code: 'ECONNRESET' })
      }
    })
    let runs = 0
    f.hub.personal = async () => {
      runs++
      return { answer }
    }
    await f.post({ ...f.save, bot: undefined, preset: { backend: 'personal', policy: 'auto', prompt: '' } })
    await f.hub.dispatch(incoming('测试分段'))
    await tick()
    const s = f.store.sessions.all()[0]
    assert.equal(f.store.history(s.id).at(-1)?.delivery?.state, 'retrying')
    const saved = f.store.outbox.all()[0]
    assert.equal(saved.part, 1)
    assert.deepEqual(
      saved.parts,
      attempts.map((a) => a.text),
    )
    assert.equal(attempts.length, 2)
    assert.ok(attempts[0].uuid)
    assert.notEqual(attempts[0].uuid, attempts[1].uuid)
    const next = await f.restart()
    await Promise.all(next.hub.deliveries.values())
    assert.equal(runs, 1)
    assert.equal(attempts.length, 3)
    if (format === '纯文本') assert.equal(attempts[2].text, '尾部')
    else for (const part of [attempts[0], attempts[2]]) assert.match(part.text, /^```js\n[\s\S]+\n```$/)
    assert.deepEqual(attempts[2], attempts[1])
    assert.equal(next.store.history(s.id).at(-1)?.delivery?.state, 'sent')
    assert.equal(next.store.outbox.all().length, 0)
  })

test('群规则在离线期间被撤销，连接恢复后跳过待发回复', async (t) => {
  const f = await fixture(t)
  const bot = f.make('群助手', {
    rules: [{ chat: 'team', platform: 'feishu', activity: 'mention', reply: 'thread' }],
  })
  await f.post({ ...f.save, bot })
  await f.hub.dispatch(incoming('问', { chat: 'team', group: true, mention: true, root: 'original' }))
  f.calls[0].status('connecting')
  await sleep(330)
  assert.equal(f.store.outbox.all().length, 1)
  f.hub.saveBot(f.owner, { ...f.store.bots.get(bot)!, rules: [] })
  f.calls[0].status('online')
  await tick()
  assert.deepEqual(f.sent, [])
  assert.equal(f.store.outbox.all().length, 0)
  assert.equal(f.store.history(f.store.sessions.all()[0].id).at(-1)?.delivery?.state, 'skipped')
})

for (const mode of ['原卡已完成', '重启续发', '超时后拒绝', '首次明确拒绝', '撤权'] as const) {
  test('最终卡片更新 · ' + mode + '，只更新原卡，未确认的卡片不另发全文', async (t) => {
    const edits: { id: string; body: string }[] = []
    const sends: string[] = []
    let status!: Parameters<Connector>[3]
    const f = await fixture(t, {}, async (_p, _c, _receive, connected, signal) => {
      status = connected
      status('online')
      return feishuMessages(
        {
          async create(req) {
            const { content, msg_type } = req!.data
            sends.push(msg_type === 'interactive' ? '进度卡' : JSON.parse(content).text)
            return { data: { message_id: 'card' } }
          },
          async get(req) {
            assert.equal(req!.path.message_id, 'card')
            return {
              data: {
                items: [
                  {
                    message_id: 'card',
                    chat_id: mode === '原卡已完成' ? 'private' : 'other',
                    sender: { sender_type: 'app', id_type: 'app_id', id: 'app' },
                    msg_type: 'interactive',
                    body: { content: edits[0].body },
                  },
                ],
              },
            }
          },
          async patch(req) {
            edits.push({ id: req!.path.message_id, body: req!.data.content })
            if (mode === '首次明确拒绝') return { code: 1 }
            if (edits.length === 1) {
              status('connecting')
              throw Error('timeout')
            }
            return { code: mode === '超时后拒绝' ? 1 : 0 }
          },
          async reply() {
            throw Error('unexpected reply')
          },
        },
        signal,
        undefined,
        undefined,
        undefined,
        'app',
      )
    })
    let resolve!: (r: { answer: string }) => void
    let runs = 0
    f.hub.personal = async () => {
      runs++
      return new Promise((done) => {
        resolve = done
      })
    }
    await f.post({ ...f.save, bot: undefined, preset: { backend: 'personal', policy: 'auto', prompt: '' } })
    await f.hub.dispatch(incoming('慢回复'))
    await sleep(610)
    const first = '首'.repeat(2999) + '😃'
    resolve({ answer: first + '尾部' })
    await tick()
    const s = f.store.sessions.all()[0]
    assert.equal(edits.length, 1)
    assert.equal(edits[0].id, 'card')
    assert.ok(edits[0].body.includes(first) && !edits[0].body.includes('尾部'))
    if (mode === '首次明确拒绝') {
      assert.deepEqual(sends, ['进度卡', first, '尾部'])
      assert.equal(f.store.outbox.all().length, 0)
      return
    }
    assert.equal(f.store.history(s.id).at(-1)?.delivery?.state, 'retrying')
    const job = f.store.outbox.all()[0]
    assert.ok(job.kind === 'reply' && job.card?.id === 'card' && job.card.attempted)
    if (mode === '撤权') {
      await f.hub.dispatch(incoming('!leave'))
      status('online')
      await tick()
      assert.equal(edits.length, 1)
      assert.deepEqual(sends, ['进度卡'])
      assert.equal(f.store.outbox.all().length, 0)
      return
    }
    const next = mode === '重启续发' ? await f.restart() : f
    if (mode !== '重启续发') status('online')
    await Promise.all(next.hub.deliveries.values())
    assert.equal(runs, 1)
    if (mode === '原卡已完成') {
      assert.equal(edits.length, 1)
      assert.deepEqual(sends, ['进度卡', '尾部'])
      assert.equal(next.store.history(s.id).at(-1)?.delivery?.state, 'sent')
      assert.equal(next.store.outbox.all().length, 0)
      return
    }
    assert.equal(edits.length, 2)
    assert.deepEqual(edits[1], edits[0])
    assert.equal(next.store.outbox.all().length, 0)
    assert.deepEqual(sends, mode === '重启续发' ? ['进度卡', '尾部'] : ['进度卡'])
    assert.equal(next.store.history(s.id).at(-1)?.delivery?.state, mode === '重启续发' ? 'sent' : 'unknown')
  })
}

test('飞书首次连接暂时中断后自动恢复，主动断开会取消待重连', async (t) => {
  let starts = 0
  const f = await fixture(t, {}, async (_p, _c, _receive, status) => {
    if (++starts !== 2) throw Object.assign(Error('offline'), { code: 'ECONNREFUSED' })
    status('online')
    return async () => {}
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await f.post(f.save)
  await tick()
  assert.equal(f.hub.platforms.feishu, 'error')
  t.mock.timers.tick(1000)
  await tick()
  assert.equal(f.hub.platforms.feishu, 'online')
  await f.post(f.save)
  await tick()
  assert.equal(starts, 3)
  await f.post({ op: 'disconnect' })
  t.mock.timers.tick(60000)
  await tick()
  assert.equal(starts, 3)
  assert.equal(f.hub.platforms.feishu, 'offline')
})
