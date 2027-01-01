import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises'
import { Store, secret, key, profile } from '../server/store.ts'
import { Hub } from '../server/hub.ts'
import { appFor } from '../server/app.ts'
import { command } from '../server/runner.ts'
import type { Bot, Job, Source } from '../shared.ts'

const bot: Bot = {
  name: '答疑',
  backend: 'personal',
  id: '',
  prompt: '',
  skills: [],
  rules: [],
  users: [],
  enabled: true,
}
function setup() {
  const store = new Store(':memory:', secret())
  const hub = new Hub(store)
  const admin = profile(store.accounts.get('admin')!)
  hub.saveMember(admin, { ...admin, ids: { feishu: 'owner' } })
  const jobs: Job[] = []
  hub.personal = async (j) => {
    jobs.push(j)
    return { answer: '完成' }
  }
  hub.send = async () => {}
  const app = appFor(hub)
  const cookies = { egri: store.ticket('admin') }
  const save = (payload: object) => app.inject({ url: '/api/bot', method: 'POST', cookies, payload })
  const close = async () => {
    await app.close()
    store.db.close()
  }
  return { hub, store, admin, app, cookies, save, close, jobs }
}
test('只有本人可发现本机目录，刷新、格式校验、冲突检测与恢复默认', async (t) => {
  const { store, app, hub, admin, save, cookies, close } = setup()
  t.after(close)
  let reads = 0
  hub.personalModels = async () => {
    reads++
    return { models: [{ id: 'route/one[1m]', efforts: [], configured: true }] }
  }
  const url = '/api/bot-models?backend=personal'
  const other = hub.saveMember(admin, { id: '', role: 'admin', name: '其他管理员', ids: {}, enabled: true })
  assert.equal((await app.inject(url)).statusCode, 401)
  assert.equal((await app.inject({ url, cookies: { egri: store.ticket(other.id) } })).statusCode, 403)
  assert.equal(reads, 0)
  for (let i = 0; i < 2; i++)
    assert.equal((await app.inject({ url, cookies })).json().models[0].id, 'route/one[1m]')
  assert.equal(reads, 1)
  await app.inject({ url: url + '&refresh=1', cookies })
  assert.equal(reads, 2)
  for (const model of ['--help', 'a b', 'https://invalid', 'sk-abcdefghijklmnop']) {
    assert.equal((await save({ ...bot, model })).statusCode, 400)
  }
  assert.equal((await save({ ...bot, backend: 'faq', model: 'opus' })).statusCode, 400)
  const { id } = (await save({ ...bot, model: 'route/one[1m]' })).json()
  assert.equal(store.bots.get(id)?.model, 'route/one[1m]')
  const defaultGroupRule = store.bots.get(id)!.defaultGroupRule
  assert.equal(defaultGroupRule?.activity, 'mention')
  const edit = {
    ...bot,
    id,
    previousRules: [],
    defaultGroupRule,
    previousDefaultGroupRule: defaultGroupRule,
  }
  assert.equal((await save(edit)).statusCode, 409)
  assert.equal((await save({ ...edit, previousModel: 'route/one[1m]' })).statusCode, 200)
  assert.equal(store.bots.get(id)?.model, undefined)
  assert.deepEqual(store.bots.get(id)?.defaultGroupRule, defaultGroupRule)
})

test('个人助手的模型隔离到智能体，网页、私聊、群问答与主动参与共用，保留安全模式', async (t) => {
  const { hub, admin, jobs, close } = setup()
  t.after(close)
  const { id } = hub.saveBot(admin, { ...bot, model: 'route/alpha' })
  const other = hub.saveBot(admin, { ...bot, name: '另一个', model: 'route/beta' })
  const a = hub.create(admin, { bot: id }),
    b = hub.create(admin, { bot: other.id })
  hub.post(a, '你好')
  hub.post(b, '你好')
  await tick()
  const latest = {
    ...bot,
    id,
    model: 'opus',
    defaultGroupRule: { activity: 'mention', reply: 'thread', participation: 'low' } as const,
  }
  hub.saveBot(admin, latest)
  hub.post(hub.get(admin, a.id), '再次提问')
  hub.platformBots.feishu = id
  const event: Source = {
    platform: 'feishu',
    sender: 'owner',
    group: false,
    mention: false,
    chat: 'dm',
    id: key(),
    text: '你好',
  }
  await hub.dispatch(event)
  await tick()
  await hub.dispatch({ ...event, id: key(), sender: 'other', group: true, chat: 'team', mention: true })
  await tick()
  await hub.dispatch({
    ...event,
    id: key(),
    sender: 'other',
    group: true,
    chat: 'newteam',
    text: '求助，谁能帮我看下？',
  })
  await tick()
  assert.deepEqual(
    jobs.map((j) => j.botModel),
    ['route/alpha', 'route/beta', 'opus', 'opus', 'opus', 'opus'],
  )
  const cli = command(jobs[4], 'group')
  assert.equal(cli[cli.indexOf('--model') + 1], 'opus')
  assert.ok(cli.includes('--safe-mode'))
  assert.equal(cli[cli.indexOf('--tools') + 1], '')
  assert.throws(() => command({ ...jobs[4], botModel: '--help' }, 'personal'))
  hub.saveBot(admin, { ...latest, model: undefined })
  hub.post(hub.get(admin, a.id), '恢复默认')
  await tick()
  assert.ok(!command(jobs.at(-1)!, 'personal').includes('--model'))
})

test('网页智能体会话可独立选模、恢复默认，飞书和其他会话仍使用智能体设置', async (t) => {
  const { hub, admin, app, cookies, close, jobs, store } = setup()
  t.after(close)
  const { id } = hub.saveBot(admin, { ...bot, model: 'route/normal' })
  const post = (url: string, payload: object) => app.inject({ method: 'POST', cookies, url, payload })
  const choice = { backend: 'personal', id: 'route/custom[1m]' }
  const create = await post('/api/create', { bot: id, botModel: choice })
  assert.equal(create.statusCode, 200)
  const session = create.json().id
  assert.deepEqual(hub.view(admin, session).sessions.find((s) => s.id === session)?.botModel, choice)
  const update = (model: string, backend = 'personal') =>
    post('/api/update', { id: session, botModel: { backend, id: model } })
  assert.equal((await update('https://bad')).statusCode, 400)
  assert.equal((await update('sk-abcdefghijklmnop')).statusCode, 400)
  assert.equal((await update('other', 'model')).statusCode, 409)
  hub.post(hub.get(admin, session), '网页')
  await tick()
  hub.post(hub.create(admin, { bot: id }), '另一个会话')
  await tick()
  hub.platformBots.feishu = id
  await hub.dispatch({
    platform: 'feishu',
    sender: 'owner',
    group: false,
    mention: false,
    chat: 'dm',
    id: key(),
    text: '来自私聊',
  })
  await tick()
  const inbox = store.sessions.all().find((s) => s.inbox)
  assert.ok(inbox)
  assert.equal((await post('/api/update', { id: inbox.id, botModel: choice })).statusCode, 403)
  assert.equal((await update('route/next')).statusCode, 200)
  hub.post(hub.get(admin, session), '换模型')
  await tick()
  assert.equal((await update('')).statusCode, 200)
  assert.equal(hub.get(admin, session).botModel, undefined)
  hub.post(hub.get(admin, session), '跟随默认')
  await tick()
  assert.deepEqual(
    jobs.map((j) => j.botModel),
    [choice.id, 'route/normal', 'route/normal', 'route/next', 'route/normal'],
  )
  assert.equal(store.bots.get(id)?.model, 'route/normal')
})

test('普通成员不可越权指定模型，后台变更清除旧选择，执行中不可改模', async (t) => {
  const { hub, admin, app, cookies, close, store } = setup()
  t.after(close)
  const member = hub.saveMember(admin, { id: '', role: 'member', name: '成员', ids: {}, enabled: true })
  const team = { ...bot, backend: 'claude' as const, users: [member.id] }
  const { id } = hub.saveBot(admin, team)
  const choice = { backend: 'claude' as const, id: 'route/mine' }
  const memberCookies = { egri: store.ticket(member.id) }
  const create = (payload: object) =>
    app.inject({ url: '/api/create', method: 'POST', cookies: memberCookies, payload })
  assert.equal((await create({ bot: id, botModel: choice })).statusCode, 403)
  const session = (await create({ bot: id })).json().id
  const edit = (id: string, auth = cookies) =>
    app.inject({ url: '/api/update', method: 'POST', cookies: auth, payload: { id, botModel: choice } })
  assert.equal((await edit(session, memberCookies)).statusCode, 403)
  assert.equal((await edit(session)).statusCode, 403)
  const own = hub.create(admin, { bot: id, botModel: choice })
  const worker = { agents: ['claude' as const], projects: [], host: 'test', models: { claude: [] } }
  hub.claim('bot', worker)
  hub.post(own, '请求')
  assert.equal((await edit(own.id)).statusCode, 409)
  const job = (await hub.claim('bot', worker))!
  assert.equal(job.botModel, choice.id)
  hub.finish(own.id, job.id, { answer: 'ok' })
  hub.saveBot(admin, { ...team, id, backend: 'faq' })
  assert.equal(hub.get(admin, own.id).botModel, undefined)
  assert.equal((await edit(own.id)).statusCode, 403)
})

test('独立执行端从提交时固定模型，不会降级到不支持选模的旧执行端', async (t) => {
  const { hub, admin, app, cookies, close } = setup()
  t.after(close)
  const worker = { agents: ['claude' as const], projects: [], host: 'assistant' }
  const capable = { ...worker, models: { claude: [{ id: 'sonnet', efforts: [] }] } }
  hub.claim('bot', worker)
  const { id } = hub.saveBot(admin, { ...bot, backend: 'claude', model: 'sonnet' })
  const s = hub.create(admin, { bot: id })
  assert.throws(() => hub.post(s, 'test'), /升级/)
  hub.claim('bot', capable)
  assert.equal(
    (await app.inject({ url: '/api/bot-models?backend=claude', cookies })).json().models[0].id,
    'sonnet',
  )
  hub.post(s, 'test')
  hub.saveBot(admin, { ...bot, id, backend: 'claude', model: 'opus' })
  const job = (await hub.claim('bot', capable))!
  assert.equal(job.botModel, 'sonnet')
  const args = command(job, true)
  assert.equal(args[args.indexOf('--model') + 1], 'sonnet')
  hub.finish(s.id, job.id, { answer: 'ok' })
  hub.post(hub.get(admin, s.id), 'test')
  assert.equal(hub.claim('bot', worker), undefined)
  assert.equal(hub.get(admin, s.id).status, 'failed')
})

test('服务端模型列表仅公开可用 ID，指定和恢复默认均体现在发送的请求中', async (t) => {
  const { hub, admin, app, cookies, close } = setup()
  t.after(close)
  const calls: string[] = []
  const http = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/v1/models')
      return res.end(
        JSON.stringify({
          data: [
            { id: 'demo-a', raw: 'secret metadata' },
            { id: 'demo-a' },
            { id: 'sk-abcdefghijklmnop' },
            { id: 'demo-b' },
          ],
        }),
      )
    let body = ''
    for await (const part of req) body += part
    calls.push(JSON.parse(body).model)
    res.end(JSON.stringify({ choices: [{ message: { content: 'done' } }] }))
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  t.after(() => {
    http.close()
  })
  const addr = http.address()
  assert.ok(addr && typeof addr !== 'string')
  hub.model = { name: 'demo-a', url: 'http://127.0.0.1:' + addr.port + '/v1/', token: 'test' }
  const response = await app.inject({ url: '/api/bot-models?backend=model', cookies })
  assert.deepEqual(response.json().models, [
    { id: 'demo-a', efforts: [] },
    { id: 'demo-b', efforts: [] },
  ])
  const { id } = hub.saveBot(admin, { ...bot, backend: 'model', model: 'demo-b' })
  const s = hub.create(admin, { bot: id })
  for (const model of ['demo-b', undefined]) {
    hub.saveBot(admin, { ...bot, backend: 'model', id, model })
    hub.post(hub.get(admin, s.id), '问答')
    for (let i = 0; i < 100 && hub.get(admin, s.id).job; i++) await delay(10)
  }
  assert.deepEqual(calls, ['demo-b', 'demo-a'])
})

test('团队对话模型用一次请求完成整理和答复，只带本人的相关条目', async (t) => {
  const { hub, admin, close } = setup()
  t.after(close)
  const calls: { model: string; messages: { role: string; content: string }[] }[] = []
  const http = createServer(async (req, res) => {
    let body = ''
    for await (const part of req) body += part
    calls.push(JSON.parse(body))
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              content: '完成',
              tool_calls: [
                {
                  type: 'function',
                  id: 'keep',
                  function: { name: 'egri_memory', arguments: '{"action":"keep","used":[1]}' },
                },
              ],
            },
          },
        ],
      }),
    )
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  t.after(() => {
    http.close()
  })
  const addr = http.address()
  assert.ok(addr && typeof addr !== 'string')
  hub.model = { name: 'default', url: 'http://127.0.0.1:' + addr.port, token: 'test' }
  const { id } = hub.saveBot(admin, { ...bot, backend: 'model', model: 'selected', prompt: 'BOT_PROMPT' })
  const book = hub.store.memory
  book.add(id, admin.id, 'decision', 'NOT_CHOSEN', 'manual')
  book.add(id, admin.id, 'preference', '自驾出行首选 RELEVANT', 'manual')
  book.add(id, 'other', 'preference', 'OTHER_OWNER', 'manual')
  const s = hub.create(admin, { bot: id })
  hub.post(s, '出行有什么建议？')
  for (let i = 0; i < 100 && hub.get(admin, s.id).job; i++) await delay(10)
  assert.deepEqual(
    calls.map((c) => c.model),
    ['selected'],
  )
  assert.doesNotMatch(JSON.stringify(calls), /OTHER_OWNER/)
  assert.match(JSON.stringify(calls[0]), /BOT_PROMPT/)
  assert.match(calls[0].messages[1].content, /RELEVANT/)
  assert.doesNotMatch(JSON.stringify(calls[0]), /NOT_CHOSEN/)
  assert.equal(hub.store.history(s.id)[1].body, '完成')
})

test('网页个人助手无论是否整理记忆都共用空闲计时，忽略旧网页秒数', async (t) => {
  const { hub, admin, close } = setup()
  t.after(close)
  const seen: unknown[] = []
  hub.personal = async (job) => {
    seen.push([job.idleOnly, job.timing?.idleMinutes, Object.hasOwn(job.timing!, 'webSeconds')])
    return { answer: '完成' }
  }
  for (const memory of [false, true]) {
    hub.personalMemory = memory
    const { id } = hub.saveBot(admin, {
      ...bot,
      name: memory ? '开启记忆' : '普通咨询',
      assistantLimits: {
        bashSeconds: 1800,
        toolChars: 24000,
        historyChars: 12000,
        historyMessages: 14,
        webSeconds: 10,
        idleMinutes: memory ? 49 : undefined,
      },
    })
    const session = hub.create(admin, { bot: id })
    hub.post(session, '请解释这个问题')
    for (let i = 0; i < 100 && hub.get(admin, session.id).job; i++) await delay(10)
  }
  assert.deepEqual(seen, [
    [true, 30, false],
    [true, 49, false],
  ])
})

test('个人助手限制仅限工作台所有者，拒绝越界、陈旧配置与跨后端提交', async (t) => {
  const { store, hub, admin, save, app, close } = setup()
  t.after(close)
  const assistantLimits = { bashSeconds: 1800, toolChars: 30000, historyChars: 45000, historyMessages: 18 }
  const { id } = (await save({ ...bot, assistantLimits })).json()
  const saved = store.bots.get(id)!
  assert.deepEqual(saved.assistantLimits, assistantLimits)
  const updated = {
    ...saved,
    previousRules: [],
    previousDefaultGroupRule: saved.defaultGroupRule,
    previousLimits: assistantLimits,
    assistantLimits: { ...assistantLimits, historyChars: 0 },
  }
  const other = hub.saveMember(admin, { id: '', role: 'admin', name: '第二管理员', enabled: true, ids: {} })
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/api/bot',
        cookies: { egri: store.ticket(other.id) },
        payload: updated,
      })
    ).statusCode,
    403,
  )
  assert.equal((await save({ ...bot, backend: 'faq', assistantLimits })).statusCode, 400)
  for (const patch of [
    { bashSeconds: 1799 },
    { bashSeconds: 7201 },
    { groupLineChars: 12001 },
    { groupChars: 120001 },
    { searchMessages: 501 },
    { searchMessages: -1 },
    { groupChars: 999 },
    { webSeconds: 9 },
    { webSeconds: 7201 },
    { idleMinutes: 29 },
    { idleMinutes: 121 },
    { toolChars: 64001 },
    { historyChars: -1 },
    { historyMessages: 1.2 },
    { unrestricted: true },
  ]) {
    assert.equal(
      (await save({ ...updated, assistantLimits: { ...assistantLimits, ...patch } })).statusCode,
      400,
    )
  }
  assert.equal((await save(updated)).statusCode, 200)
  assert.equal((await save(updated)).statusCode, 409)
  assert.equal(store.bots.get(id)!.assistantLimits?.historyChars, 0)
})

test('个人助手工具开关限制字段和后端，阻止陈旧页面覆盖已撤销的权限', async (t) => {
  const { store, save, close } = setup()
  t.after(close)
  const assistantTools = { bash: true, skills: true, dispatch: true, environment: false, schedules: false }
  for (const bad of [{ ...assistantTools, bash: 1 }, { ...assistantTools, write: true }, { bash: true }]) {
    assert.equal((await save({ ...bot, assistantTools: bad })).statusCode, 400)
  }
  assert.equal((await save({ ...bot, backend: 'faq', assistantTools })).statusCode, 400)
  const { id } = (await save({ ...bot, assistantTools })).json()
  const saved = store.bots.get(id)!
  const payload = { ...saved, previousRules: [], previousDefaultGroupRule: saved.defaultGroupRule }
  assert.equal((await save({ ...payload, assistantTools: undefined })).statusCode, 409)
  const edit = {
    ...payload,
    previousAssistantTools: assistantTools,
    assistantTools: { ...assistantTools, bash: false },
  }
  assert.equal((await save(edit)).statusCode, 200)
  assert.equal((await save({ ...payload, previousAssistantTools: assistantTools })).statusCode, 409)
  assert.deepEqual(store.bots.get(id)!.assistantTools, edit.assistantTools)
})
