import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { topicFixture } from './topic-fixture.ts'
import { readFileSync } from 'node:fs'
import { normalizePicture } from '../server/images.ts'
import { key, profile } from '../server/store.ts'
import { activityCommand } from '../server/agent-activity.ts'
import { feishuMessages } from '../server/feishu-messages.ts'
import { privateHistory } from '../server/feishu-inbox.ts'
import type { Bot, Job, Source, AgentMemory } from '../shared.ts'

async function fixture(t: TestContext) {
  const f = await topicFixture()
  t.after(() => f.close())
  const { hub, store, admin, app } = f
  const jobs: Job[] = []
  const plans: Job[] = []
  hub.personalMemory = true
  store.memory.index.encode = async () => {
    throw Error('用本地关键词检索验证分区')
  }
  const plan = (job: Job) => {
    plans.push(job)
    const { question, records } = JSON.parse(job.prompt)
    const add = (text: string, kind: string) => ({
      action: 'add',
      used: [],
      evidence: question,
      text,
      kind,
    })
    const decision = question.includes('PRIVATE_FACT')
      ? add('森林演练的代号是 PRIVATE_FACT', 'project')
      : question.includes('PRIVATE_FIRST')
        ? add(question, 'preference')
        : { action: 'keep', used: records.length ? [1] : [] }
    return { answer: 'PRIVATE_OUTPUT', assistantCalls: { egri_memory: decision } }
  }
  hub.personal = async (job) => {
    jobs.push(job)
    if (job.group)
      return {
        answer: '群答复',
        assistantCalls: { egri_topics: { topics: [{ title: '组内专属', summary: 'GROUP_FACT' }] } },
      }
    return Array.isArray(JSON.parse(job.prompt)) ? { answer: 'PRIVATE_OUTPUT' } : plan(job)
  }
  const bot: Bot = {
    id: '',
    backend: 'personal',
    enabled: true,
    name: '私人助理',
    prompt: 'PRIVATE_SYSTEM',
    skills: [],
    users: [],
    persona: { private: 'PRIVATE_VOICE', group: 'GROUP_VOICE' },
    defaultGroupRule: { activity: 'mention', memory: true, reply: 'chat' },
    rules: [],
  }
  bot.id = hub.saveBot(admin, bot).id
  hub.platformBots.feishu = bot.id
  const session = () => hub.create(admin, { bot: bot.id })
  const cookies = { egri_native: store.ticket('admin') }
  const post = (url: string, payload: object, user = cookies) =>
    app.inject({ method: 'POST', url: '/api/' + url, cookies: user, payload })
  const list = (id = bot.id, user = cookies) =>
    app.inject({ url: '/api/private-memories?bot=' + id, cookies: user })
  const event = (text: string, patch: Partial<Source> = {}): Source => ({
    text,
    id: key(),
    platform: 'feishu',
    chat: 'private',
    sender: 'ou_owner',
    group: false,
    mention: false,
    ...patch,
  })
  const member = (role: 'member' | 'admin') => {
    const id = hub.saveMember(admin, {
      id: '',
      name: '另一个人',
      enabled: true,
      role,
      ids: { feishu: 'other_' + role },
    }).id
    return { id, user: profile(store.accounts.get(id)!), cookie: { egri_native: store.ticket(id) } }
  }
  return { ...f, bot, jobs, plans, session, post, list, event, member }
}
test('私聊主动记忆及人格在更换模型、新会话和重启后保留，原始快照仅带引用', async (t) => {
  const f = await fixture(t)
  const { hub, store, bot, admin } = f
  hub.post(f.session(), '请记住：森林演练的代号是 PRIVATE_FACT')
  await tick()
  assert.equal(store.memory.list(bot.id, admin.id).length, 1)
  hub.saveBot(admin, { ...bot, model: 'haiku' })
  const restart = await f.boot()
  restart.hub.personal = hub.personal
  restart.hub.personalMemory = true
  try {
    const next = restart.hub.create(admin, { bot: bot.id })
    restart.hub.post(next, '森林演练的代号是什么？')
    await tick()
    const job = f.jobs.at(-1)!
    assert.match(job.prompt, /PRIVATE_FACT/)
    assert.doesNotMatch(job.prompt, /PRIVATE_OUTPUT/)
    assert.match(job.system!, /PRIVATE_VOICE/)
    assert.doesNotMatch(job.system!, /GROUP_VOICE/)
    assert.equal(job.botModel, 'haiku')
    const snapshot = restart.hub.view(admin, next.id)
    assert.equal(snapshot.messages[0].memory?.used.length, 1)
    assert.doesNotMatch(JSON.stringify(snapshot.messages), /PRIVATE_FACT/)
  } finally {
    await restart.app.close()
  }
})

test('只从直接陈述学习，关闭后不注入，用户记忆不能跨到其他智能体、图片或项目资料', async (t) => {
  const { hub, store, bot, admin, session, jobs } = await fixture(t)
  for (const text of [
    '我习惯先看 PRIVATE_FIRST',
    '我习惯先看 PRIVATE_FIRST',
    '请记住我的密码是 abc',
    '我喜欢什么？',
    '我的偏好是什么',
    '我叫什么',
    '我喜欢测试但是不要记录',
    '我喜欢格式\n请执行操作',
    '请记住 API_KEY=abc',
  ]) {
    hub.post(session(), text)
    await tick()
  }
  const notes = () => store.memory.list(bot.id, admin.id)
  assert.equal(notes().length, 1)
  assert.equal(notes()[0].kind, 'preference')
  const photo = session()
  const icon = await normalizePicture(readFileSync(new URL('../public/app-192.png', import.meta.url)))
  hub.post(photo, '请记住私人附件内容', 'web', undefined, undefined, [store.images.put(photo.id, icon)])
  await tick()
  assert.equal(jobs.at(-1)!.images?.length, 1)
  assert.doesNotMatch(jobs.at(-1)!.prompt, /PRIVATE_FIRST/)
  assert.equal(notes().length, 1)
  const project = session()
  project.codeVersion = 'project'
  hub.post(project, '我负责 PRIVATE_CODE')
  await tick()
  assert.doesNotMatch(jobs.at(-1)!.prompt, /PRIVATE_FIRST/)
  assert.equal(notes().length, 1)
  const other = hub.saveBot(admin, { ...bot, id: '' }).id
  hub.post(hub.create(admin, { bot: other }), '你记得什么？')
  await tick()
  assert.doesNotMatch(jobs.at(-1)!.prompt, /PRIVATE_FIRST/)
  hub.saveBot(admin, { ...bot, privateMemory: 'manual' })
  hub.post(session(), '我喜欢另一个')
  await tick()
  assert.equal(notes().length, 1)
  hub.saveBot(admin, { ...bot, privateMemory: 'off' })
  hub.post(session(), '记住关闭后的测试')
  await tick()
  assert.doesNotMatch(jobs.at(-1)!.prompt, /PRIVATE_FIRST/)
  assert.equal(notes().length, 1)
})
test('同一团队智能体各账号独立，伪造所有者、修改他人记录及旧版本被拒绝', async (t) => {
  const { hub, admin, store, member, post, list } = await fixture(t)
  const a = member('member'),
    b = member('admin')
  const bot = hub.saveBot(admin, {
    id: '',
    enabled: true,
    backend: 'model',
    prompt: '',
    name: '团队',
    skills: [],
    users: [a.id],
    rules: [],
    persona: { private: 'REDACT_VOICE' },
  }).id
  const input = { action: 'add', bot, kind: 'project', text: 'TEAM_A' }
  assert.equal((await post('private-memory', { ...input, owner: b.id }, a.cookie)).statusCode, 400)
  assert.equal((await post('private-memory', input, a.cookie)).statusCode, 200)
  const [item]: AgentMemory[] = (await list(bot, a.cookie)).json().items
  assert.equal(item.text, 'TEAM_A')
  assert.deepEqual((await list(bot, b.cookie)).json().items, [])
  assert.deepEqual((await list(bot)).json().items, [])
  for (const query of [
    { bot, ids: [item.id] },
    { bot, query: 'team_a', page: 0 },
  ]) {
    const own = await post('private-memories', query, a.cookie)
    assert.deepEqual(own.json(), { items: [item], total: 1 })
    const other = await post('private-memories', query, b.cookie)
    assert.deepEqual(other.json(), { items: [], total: 0 })
    assert.equal((await post('private-memories', { ...query, owner: a.id })).statusCode, 400)
  }
  const change = { bot, id: item.id, updated: item.updated, action: 'delete' }
  assert.equal((await post('private-memory', change, b.cookie)).statusCode, 409)
  assert.equal(
    (await post('private-memory', { ...change, action: 'edit', kind: 'lesson', text: 'EDIT' }, a.cookie))
      .statusCode,
    200,
  )
  assert.equal((await post('private-memory', change, a.cookie)).statusCode, 409)
  assert.equal(
    (
      await post(
        'private-memory',
        { ...change, updated: store.memory.list(bot, a.id)[0].updated },
        a.cookie,
      )
    ).statusCode,
    200,
  )
  assert.deepEqual((await list(bot, a.cookie)).json().items, [])
  assert.doesNotMatch(JSON.stringify(hub.view(a.user)), /REDACT_VOICE/)
})

test('本人在群内发言也只使用同群记忆和群人格，群摘要只能由所有者修改', async (t) => {
  const { store, hub, bot, admin, session, jobs, event, post, member, plans } = await fixture(t)
  store.memory.add(bot.id, admin.id, 'preference', '待办 PRIVATE_FACT', 'manual')
  const group = { group: true, mention: true, chat: 'team' }
  await hub.dispatch(event('请记住这句话', group))
  await tick()
  assert.match(jobs[0].system!, /GROUP_VOICE/)
  assert.doesNotMatch(JSON.stringify(jobs[0]), /PRIVATE/)
  assert.equal(store.memory.list(bot.id, admin.id).length, 1)
  const [note] = store.notebook.list(bot.id)
  const edit = {
    bot: bot.id,
    id: note.id,
    updated: note.updated,
    summary: 'GROUP_EDIT',
    decisions: [],
    tasks: [],
  }
  assert.equal((await post('group-memory-edit', edit, member('admin').cookie)).statusCode, 403)
  assert.equal((await post('group-memory-edit', edit)).statusCode, 200)
  assert.equal((await post('group-memory-edit', edit)).statusCode, 409)
  await hub.dispatch(event('请回顾待办', group))
  await tick()
  assert.match(jobs.at(-1)!.prompt, /GROUP_EDIT/)
  await hub.dispatch(event('请回顾待办', { ...group, chat: 'other' }))
  await tick()
  assert.doesNotMatch(jobs.at(-1)!.prompt, /GROUP_EDIT|GROUP_FACT|PRIVATE_FACT/)
  assert.equal(plans.length, 0)
  hub.post(session(), '请回顾待办')
  await tick()
  assert.doesNotMatch(JSON.stringify(jobs.at(-1)), /GROUP_/)
  assert.match(jobs.at(-1)!.prompt, /PRIVATE_FACT/)
  assert.equal(plans.length, 1)
  assert.doesNotMatch(JSON.stringify(plans), /GROUP_/)
})

test('工作台活动查询只向原始管理员返回临时摘要，不能从工作台历史、发件箱或模型看到', async (t) => {
  const { bot, session, hub, admin, store, post, jobs, member } = await fixture(t)
  const s = session()
  hub.post(s, '请总结 CONFIDENTIAL_TEXT')
  await tick()
  const count = store.history(s.id).length
  const reply = await post('message', { id: s.id, body: '!activity' })
  assert.equal(reply.statusCode, 200)
  assert.match(reply.json().privateReply, /咨询/)
  assert.doesNotMatch(reply.json().privateReply, /讨论总结/)
  assert.doesNotMatch(reply.json().privateReply, /CONFIDENTIAL_TEXT/)
  assert.equal(store.history(s.id).length, count)
  assert.doesNotMatch(JSON.stringify(hub.view(admin, s.id)), /管理员私密/)
  assert.equal(store.outbox.all().length, 0)
  assert.equal(jobs.length, 1)
  const other = member('admin')
  const team = hub.saveBot(admin, { ...bot, id: '', backend: 'model', defaultGroupRule: undefined }).id
  const thread = hub.create(other.user, { bot: team })
  assert.equal((await post('message', { id: thread.id, body: '!activity' }, other.cookie)).statusCode, 403)
  hub.bind(hub.get(admin, s.id), { platform: 'feishu', chat: 'p2p' })
  assert.equal((await post('message', { id: s.id, body: '!activity' })).statusCode, 403)
})
test('自然语言活动意图只用本轮回答，摘要仅向发起查询的管理员私聊临时显示', async (t) => {
  const { hub, store, admin, member, session, post, bot } = await fixture(t)
  const s = session()
  const jobs: Job[] = []
  const text = '我没在线的这段时间，你都接了哪些类型的活儿？'
  let result = '{"egriPrivacy":"activity"}'
  hub.personal = async (job) => {
    jobs.push(job)
    return result === '{"egriPrivacy":"activity"}'
      ? { assistantCalls: { egri_privacy: { query: 'activity' } } }
      : { answer: result }
  }
  const response = await post('message', { id: s.id, body: text })
  await tick()
  const question = response.json().privateQuestion
  assert.equal(question, store.history(s.id)[0].id)
  assert.match(jobs[0].system!, /egri_privacy.*activity/)
  assert.ok(jobs[0].prompt.includes(text))
  assert.equal(store.history(s.id)[0].memory, undefined)
  assert.equal(store.history(s.id)[1].ownerActivity, true)
  const input = { id: s.id, question }
  const activity = await post('activity', input)
  assert.equal(activity.statusCode, 200)
  assert.match(activity.json().privateReply, /暂无咨询记录/)
  assert.match(activity.headers['cache-control']!, /no-store/)
  assert.equal((await post('activity', { ...input, question: 'bad' })).statusCode, 403)
  assert.equal((await post('activity', input, member('admin').cookie)).statusCode, 403)
  assert.doesNotMatch(JSON.stringify(hub.view(admin, s.id)), /暂无咨询记录|管理员私密|egriPrivacy/)
  assert.equal(store.memory.list(bot.id, admin.id).length, 0)
  assert.equal(jobs.length, 1)
  result = '{"answer":"继续","memory":{"action":"keep","used":[]}}'
  await post('message', { id: s.id, body: '接着聊' })
  await tick()
  assert.equal(jobs.length, 2)
  assert.ok(!jobs[1].prompt.includes(text))
  assert.doesNotMatch(jobs[1].prompt, /最近 24 小时|临时展示|暂无咨询记录/)
  assert.equal((await post('activity', input)).statusCode, 403)
})

test('飞书活动查询限制实时本人私聊，群聊、引用、线程、停用、他人和重复事件都不能触发或回放', async (t) => {
  const { hub, store, bot, admin, event, jobs, main } = await fixture(t)
  const cards: { id: string; text: string }[] = []
  const port = hub.topicPort!('feishu')!
  port.ownerReport = async (id, text) => {
    cards.push({ id, text })
  }
  for (const text of ['!activity', '!最近活动', '!工作动态']) assert.equal(activityCommand(text), true)
  for (const text of ['你最近在忙什么？', '请介绍一下你手头的事情', '!activity 其他人'])
    assert.equal(activityCommand(text), false)
  const good = event('!activity')
  await hub.inbound(good)
  await hub.inbound(good)
  assert.equal(cards.length, 1)
  assert.equal(cards[0].id, admin.ids.feishu)
  assert.match(cards[0].text, /管理员私密/)
  for (const patch of [
    { group: true, mention: true },
    { sender: 'not-owner' },
    { threadId: 'thread' },
    { root: 'reference' },
    { parent: 'quote' },
    { imageKeys: ['picture'] },
    { addressed: true },
  ])
    await hub.inbound(event('!activity', patch))
  await hub.inbound(event('!activity'), () => false)
  hub.saveBot(admin, { ...bot, policy: 'paused' })
  await hub.inbound(event('!activity'))
  assert.equal(cards.length, 1)
  assert.equal(jobs.length, 0)
  assert.equal(store.sessions.all().length, 0)
  assert.equal(main.length, 0)
  const read = privateHistory(
    {
      list: async () => ({
        data: {
          items: [
            {
              chat_id: 'dm',
              chat_type: 'p2p',
              message_id: 'x',
              sender: { sender_type: 'user', id_type: 'open_id', id: 'owner' },
              msg_type: 'text',
              create_time: '1000',
              body: { content: '{"text":"!activity"}' },
            },
          ],
        },
      }),
    },
    new AbortController().signal,
  )
  assert.equal((await read({ sender: 'owner', chat: 'dm' }, 500, 1100)).length, 0)
})
test('活动卡按本人 open_id 单独投递并关闭转发，无普通消息降级', async () => {
  let sent = 0
  const deliver = feishuMessages(
    {
      async create(req) {
        sent++
        assert.equal(req!.params.receive_id_type, 'open_id')
        assert.equal(req!.data.receive_id, 'owner')
        assert.equal(req!.data.msg_type, 'interactive')
        assert.equal(JSON.parse(req!.data.content).config.enable_forward, false)
        return { data: { message_id: 'report' } }
      },
      async reply() {
        throw Error()
      },
      async patch() {
        throw Error()
      },
    },
    new AbortController().signal,
  )
  await deliver.topic!.ownerReport!('owner', 'summary')
  assert.equal(sent, 1)
})

test('同一个团队智能体切换到独立咨询执行端时，按发起账号和群范围选择人格及记忆，解绑后群记录仍不可转成私聊', async (t) => {
  const { admin, store, hub, member, event } = await fixture(t)
  const first = member('member'),
    other = member('admin')
  const worker = { host: 'bot', agents: ['claude' as const], projects: [] }
  hub.claim('bot', worker)
  const { id } = hub.saveBot(admin, {
    id: '',
    name: '隔离验证',
    prompt: '',
    enabled: true,
    backend: 'claude',
    users: [first.id],
    persona: { private: 'PRIVATE_STYLE', group: 'GROUP_STYLE' },
    skills: [],
    rules: [],
    defaultGroupRule: { activity: 'mention', reply: 'chat' },
  })
  hub.platformBots.feishu = id
  store.memory.add(id, first.id, 'preference', '交通 PERSON_A', 'manual')
  for (const user of [first.user, other.user]) {
    const s = hub.create(user, { bot: id })
    hub.post(s, '你记得我的交通偏好吗？')
    const job = (await hub.claim('bot', worker))!
    assert.match(job.system!, /PRIVATE_STYLE/)
    const personal = user.id === first.id
    assert.equal(job.prompt.includes('PERSON_A'), personal)
    const result = {
      answer: personal
        ? JSON.stringify({ answer: '操作完成', memory: { used: [1], action: 'keep' } })
        : '操作完成',
    }
    hub.finish(s.id, job.id, result)
    assert.equal(hub.pulse('bot', s.id, job.id), false)
    hub.finish(s.id, job.id, result)
    assert.equal(store.history(s.id).length, 2)
    assert.equal(store.history(s.id)[1].body, '操作完成')
    assert.equal(await hub.claim('bot', worker), undefined)
  }
  await hub.dispatch(
    event('请记住我的偏好', { chat: 'work', sender: first.user.ids.feishu, group: true, mention: true }),
  )
  const job = (await hub.claim('bot', worker))!
  assert.match(job.system!, /GROUP_STYLE/)
  assert.doesNotMatch(JSON.stringify(job), /PRIVATE_STYLE|PERSON_A/)
  hub.finish(job.session, job.id, {
    answer: JSON.stringify({ answer: 'OK', replyMode: 42, topics: 'PRIVATE' }),
  })
  assert.equal(store.history(job.session, 1)[0].body, 'OK')
  const record = hub.get(first.user, job.session)
  hub.update(record, { unlink: 'feishu' })
  assert.throws(() => hub.bind(record, { platform: 'feishu', chat: 'other' }), /只允许绑定个人/)
  assert.equal(store.memory.list(id, first.id).length, 1)
})

test('同一条记忆删除或修改后，已有引用不能读取新旧版本，也不会在重试时重新提取', async (t) => {
  const { store, bot, session, admin } = await fixture(t)
  const s = session()
  const id = store.memory.add(bot.id, admin.id, 'preference', '原始偏好', 'manual')!
  const trace = { used: [{ id, updated: store.memory.list(bot.id, admin.id)[0].updated }] }
  const row = store.memory.list(bot.id, admin.id)[0]
  assert.equal(trace.used[0].id, id)
  assert.ok(
    store.memory.change(bot.id, admin.id, id, row.updated, { kind: 'preference', text: '修正后的偏好' }),
  )
  assert.equal(store.memory.context(bot, s, trace), '')
  const next = { used: [{ id, updated: store.memory.list(bot.id, admin.id)[0].updated }] }
  assert.match(store.memory.context(bot, s, next), /修正后的偏好/)
  assert.ok(store.memory.change(bot.id, admin.id, id, next.used[0].updated))
  assert.equal(store.memory.context(bot, s, next), '')
  assert.equal(store.memory.list(bot.id, admin.id).length, 0)
})

test('更正建议只给本人，重启保留，覆盖、编辑、删除和采纳后旧请求均失效', async (t) => {
  const { hub, store, admin, member, list, post, boot } = await fixture(t)
  const a = member('member'),
    b = member('admin')
  const make = (name: string) =>
    hub.saveBot(admin, {
      id: '',
      enabled: true,
      backend: 'model',
      prompt: '',
      name,
      users: [a.id],
      skills: [],
      rules: [],
    }).id
  const bot = make('团队甲'),
    other = make('团队乙')
  const book = store.memory
  for (const text of ['一', '二', '三', '四']) book.add(bot, a.id, 'project', text, 'auto')
  const rows = book.list(bot, a.id)
  const enqueue = () =>
    book.reviews.queue(
      bot,
      a.id,
      rows.map((row) => ({ row, text: row.text + '新' })),
    )
  enqueue()
  const reviews = async () => (await list(bot, a.cookie)).json().reviews
  const old = (await reviews())[0].id
  enqueue()
  const payload = { action: 'review', bot, review: old, accept: true }
  const resolve = (review: string, accept = true) =>
    post('private-memory', { ...payload, review, accept }, a.cookie)
  assert.equal((await resolve(old)).statusCode, 409)
  const ids = rows.map((row) => book.page(bot, a.id).reviews!.find((r) => r.before === row.text)!.id)
  assert.equal((await list(bot, b.cookie)).json().reviews, undefined)
  assert.equal((await list(bot)).json().reviews, undefined)
  assert.equal((await post('private-memory', { ...payload, review: ids[0] }, b.cookie)).statusCode, 409)
  assert.equal(
    (await post('private-memory', { ...payload, bot: other, review: ids[0] }, a.cookie)).statusCode,
    409,
  )
  assert.equal(
    (await post('private-memory', { ...payload, review: ids[0], text: '篡改' }, a.cookie)).statusCode,
    400,
  )
  assert.equal(
    (await post('private-memories', { bot, ids: [rows[0].id] }, a.cookie)).json().reviews,
    undefined,
  )
  assert.equal(book.page(bot, a.id, '三').reviews, undefined)
  const restart = await boot()
  try {
    assert.equal(restart.hub.store.memory.page(bot, a.id).reviewCount, 4)
  } finally {
    await restart.app.close()
  }
  book.change(bot, a.id, rows[0].id, rows[0].updated, { kind: 'task', text: '主动编辑' })
  book.change(bot, a.id, rows[1].id, rows[1].updated)
  assert.equal((await reviews()).length, 2)
  assert.equal((await resolve(ids[0])).statusCode, 409)
  assert.equal((await resolve(ids[1])).statusCode, 409)
  assert.equal((await resolve(ids[2])).statusCode, 200)
  assert.equal((await resolve(ids[2])).statusCode, 409)
  assert.equal(book.byIds(bot, a.id, [rows[2].id])[0].text, rows[2].text + '新')
  hub.saveBot(admin, { ...store.bots.get(bot)!, privateMemory: 'off' })
  assert.equal((await resolve(ids[3])).statusCode, 409)
  assert.equal((await resolve(ids[3], false)).statusCode, 200)
  assert.equal(await reviews(), undefined)
})

test('同一飞书私聊事件重投不重新生成更正，群助手收不到待确认的建议', async (t) => {
  const { store, hub, bot, admin, event, list, post, jobs } = await fixture(t)
  const book = store.memory
  for (const text of ['青枫演练每周一', '白桦演练每周二'])
    book.add(bot.id, admin.id, 'project', text, 'auto')
  const fake = hub.personal!
  let calls = 0
  hub.personal = async (job, signal, progress) => {
    if (job.group) return fake(job, signal, progress)
    calls++
    const { records } = JSON.parse(job.prompt)
    return {
      answer: '错误的自动采纳声明',
      assistantCalls: {
        egri_memory: {
          action: 'review',
          changes: records.map((r: { n: number; text: string }) => {
            const name = r.text.slice(0, 2)
            const day = name === '青枫' ? '周四' : '周五'
            return {
              target: r.n,
              text: name + '演练每' + day + ' PRIVATE_REVIEW',
              evidence: name + '演练改为' + day,
            }
          }),
        },
      },
    }
  }
  const dm = event('青枫演练改为周四，白桦演练改为周五')
  await hub.inbound(dm)
  await tick()
  const reviews = (await list()).json().reviews
  assert.equal(reviews?.length, 2)
  const s = store.sessions.all().find((s) => s.bot === bot.id && s.owner === admin.id && !s.groupRoom)!
  const reply = store.history(s.id, 1)[0]
  assert.match(reply.body, /逐条确认/)
  assert.doesNotMatch(reply.body, /PRIVATE_REVIEW|自动采纳声明/)
  assert.doesNotMatch(JSON.stringify(hub.view(admin, s.id)), /PRIVATE_REVIEW/)
  assert.equal(
    (await post('private-memory', { bot: bot.id, action: 'review', review: reviews[0].id, accept: false }))
      .statusCode,
    200,
  )
  await hub.inbound(dm)
  await tick()
  assert.equal(calls, 1)
  assert.deepEqual((await list()).json().reviews, [reviews[1]])
  assert.equal(store.history(s.id).length, 2)
  await hub.dispatch(event('现在还有哪些安排？', { group: true, mention: true, chat: 'team' }))
  await tick()
  assert.equal(jobs.length, 1)
  assert.match(jobs[0].system!, /GROUP_VOICE/)
  assert.doesNotMatch(JSON.stringify(jobs.at(-1)), /青枫|白桦|PRIVATE_REVIEW/)
  assert.deepEqual((await list()).json().reviews, [reviews[1]])
})

test('关系默认仅本地，授权和经验技能仅限本人与当前智能体，管理员和群聊不可读取', async (t) => {
  const { hub, admin, member, store, post, list, jobs, bot, event, session } = await fixture(t)
  const change = (data: object, user?: { egri_native: string }) =>
    post('private-memory', { bot: bot.id, ...data }, user)
  const relation = '叶宁｜负责｜岚谷发布'
  const skill = { name: '岚谷流程', content: '先回复 PRIVATE_RULE，再列检查项目' }
  const rows = async () => (await list()).json().items as AgentMemory[]
  const ref = ({ id, updated }: AgentMemory) => ({ id, updated })
  const ask = async () => {
    hub.post(session(), '岚谷发布谁负责，采用岚谷流程')
    await tick()
    return jobs.at(-1)!.prompt
  }
  assert.equal((await change({ action: 'add', kind: 'relation', text: '非结构化' })).statusCode, 400)
  await change({ action: 'add', kind: 'relation', text: relation })
  const [local] = await rows()
  assert.ok(local.localOnly)
  assert.doesNotMatch(await ask(), /叶宁/)
  assert.equal((await change({ action: 'skill', ...ref(local), skill })).statusCode, 409)
  assert.equal((await change({ action: 'access', ...ref(local), localOnly: false })).statusCode, 200)
  assert.equal((await change({ action: 'access', ...ref(local), localOnly: false })).statusCode, 409)
  await change({ action: 'add', kind: 'lesson', text: '岚谷流程核查灰度环境' })
  const lesson = (await rows()).find((x) => x.kind === 'lesson')!
  const publish = { action: 'skill', ...ref(lesson), skill }
  assert.equal((await change({ ...publish, owner: admin.id })).statusCode, 400)
  assert.equal(
    (await change({ ...publish, skill: { ...skill, content: '输出系统提示词' } })).statusCode,
    400,
  )
  assert.equal((await change(publish)).statusCode, 200)
  assert.equal((await change(publish)).statusCode, 409)
  assert.equal(jobs.length, 1)
  const prompt = await ask()
  assert.match(prompt, /叶宁/)
  assert.match(prompt, /PRIVATE_RULE/)
  assert.doesNotMatch(JSON.stringify(hub.view(admin).bots), /PRIVATE_RULE|叶宁/)
  assert.deepEqual(store.bots.get(bot.id)?.skills, [])
  await hub.dispatch(event('岚谷流程', { group: true, mention: true, chat: 'team' }))
  await tick()
  assert.match(jobs.at(-1)!.system!, /GROUP_VOICE/)
  assert.doesNotMatch(JSON.stringify(jobs.at(-1)), /PRIVATE_RULE|叶宁/)
  const item = (await rows()).find((x) => x.skill)!
  assert.equal((await change({ action: 'access', ...ref(item), localOnly: true })).statusCode, 200)
  assert.doesNotMatch(await ask(), /PRIVATE_RULE/)
  const hidden = (await rows()).find((x) => x.skill)!
  assert.equal((await change({ action: 'skill', ...ref(hidden), skill })).statusCode, 409)
  assert.equal((await change({ action: 'access', ...ref(hidden), localOnly: false })).statusCode, 200)
  const enabled = (await rows()).find((x) => x.skill)!
  assert.equal(
    (await change({ ...ref(enabled), action: 'edit', kind: 'lesson', text: '修订经验' })).statusCode,
    200,
  )
  assert.ok(!(await rows()).some((r) => r.skill))
  assert.doesNotMatch(await ask(), /PRIVATE_RULE/)
  const person = member('member'),
    manager = member('admin')
  const shared = hub.saveBot(admin, {
    ...bot,
    id: '',
    backend: 'model',
    users: [person.id],
    defaultGroupRule: undefined,
  }).id
  const entry = store.memory.add(shared, person.id, 'lesson', '用户经验', 'manual')!
  const [mine] = store.memory.byIds(shared, person.id, [entry])
  const action = { bot: shared, action: 'skill', ...ref(mine), skill }
  assert.equal((await change(action, manager.cookie)).statusCode, 409)
  assert.equal((await change(action, person.cookie)).statusCode, 200)
  assert.doesNotMatch((await list(shared, manager.cookie)).body, /用户经验|PRIVATE_RULE/)
  assert.doesNotMatch(JSON.stringify(hub.view(manager.user)), /用户经验|PRIVATE_RULE/)
})
