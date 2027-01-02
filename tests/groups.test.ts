import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { join } from 'node:path'
import { mkdtempSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import type { Bot, Source, Channel, Job } from '../shared.ts'
import { entries } from '../src/sessions.ts'
import { Hub } from '../server/hub.ts'
import { webActivity } from '../server/agent-activity.ts'
import { validReview } from '../server/group-assistant.ts'
import { Store, secret, key, profile } from '../server/store.ts'
import { appFor } from '../server/app.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { feishuHistory } from '../server/feishu-history.ts'
import { command } from '../server/runner.ts'
import { fromFeishu } from '../server/platforms.ts'

function event(text: string, patch: Partial<Source> = {}): Source {
  return {
    platform: 'feishu',
    group: true,
    chat: 'team',
    sender: 'guest',
    mention: true,
    id: key(),
    text,
    ...patch,
  }
}
function setup(store = new Store(':memory:', secret())) {
  const hub = new Hub(store)
  const owner = profile(store.accounts.get('admin')!)
  hub.saveMember(owner, { ...owner, ids: { feishu: 'owner' } })
  const answers: { link: Channel; text: string }[] = []
  const jobs: (Job & { group?: boolean })[] = []
  hub.send = async (link, text) => {
    answers.push({ link, text })
  }
  hub.personal = async (job) => {
    jobs.push(job)
    return { answer: '答复' }
  }
  const bot: Bot = {
    id: '',
    enabled: true,
    name: '助手',
    backend: 'personal',
    prompt: 'PRIVATE_PROMPT',
    users: [],
    skills: [{ name: 'PRIVATE_SKILL', content: 'PRIVATE_CONTENT' }],
    defaultGroupRule: { activity: 'quiet', reply: 'thread' },
    rules: [{ platform: 'feishu', chat: 'team', activity: 'mention', groupContext: true, reply: 'thread' }],
  }
  bot.id = hub.saveBot(owner, bot).id
  hub.platformBots.feishu = bot.id
  return { hub, store, bot, owner, jobs, answers }
}

test('指定群仅响应 @，不保存路过消息，成员及话题共享一条记录，模型输入每轮隔离', async () => {
  const { hub, owner, store, bot, jobs, answers } = setup()
  let reads = 0
  hub.readGroup = async (e) => {
    reads++
    return [{ speaker: '成员1', text: '引文' + e.root }]
  }
  for (let i = 0; i < 500; i++) hub.receive(event('路过', { mention: false }))
  assert.equal(store.db.prepare('select count(*) n from received').get()?.n, 0)
  assert.equal(hub.receive(event('提问', { chat: 'other' })), undefined)
  assert.equal(reads, 0)
  assert.equal(store.sessions.all().length, 0)
  const input = event('总结一下', { root: 'A' })
  await hub.dispatch(input)
  await hub.dispatch(input)
  await tick()
  await hub.dispatch(event('问题二', { root: 'B', sender: 'guest2' }))
  await tick()
  assert.deepEqual(
    answers.map((a) => a.link.thread),
    ['A', 'B'],
  )
  assert.equal(reads, 2)
  assert.equal(jobs.length, 2)
  assert.equal(jobs[1].group, true)
  assert.equal(jobs[1].project, undefined)
  assert.equal(jobs[1].resume, undefined)
  assert.doesNotMatch(JSON.stringify(jobs[1]), /PRIVATE_|引文A|总结一下/)
  assert.doesNotMatch(jobs[1].prompt, /答复/)
  assert.match(jobs[1].prompt, /引文B/)
  const args = command(jobs[1], 'group')
  assert.ok(
    args.includes('--safe-mode') &&
      args.includes('--no-session-persistence') &&
      args.includes('--strict-mcp-config'),
  )
  assert.equal(args[args.indexOf('--tools') + 1], '')
  const [room] = store.sessions.all()
  assert.equal(store.sessions.all().length, 1)
  assert.ok(room.groupRoom)
  assert.equal(store.history(room.id).length, 4)
  assert.doesNotMatch(JSON.stringify(store.history(room.id)), /引文/)
  assert.deepEqual(hub.view(owner).sessions, [])
  assert.equal(hub.view(owner, room.id).selected, room.id)
  assert.deepEqual(entries(hub.view(owner, room.id)), [])
  assert.equal(store.sessions.platformPage(owner.id, [bot.id], 0).records[0].group, true)
  assert.throws(() => hub.bind(room, { platform: 'feishu', chat: 'private' }), /个人会话/)
  assert.match(hub.receive(event('私聊', { group: false }))!, /未获授权/)
})

test('个人助手无需指定群即可响应新群 @，默认读近期讨论、按群记忆，写入和私聊仍隔离', async () => {
  const { hub, owner, store, bot, jobs, answers } = setup()
  const input = { ...bot, id: '', rules: [], defaultGroupRule: undefined }
  const { id } = hub.saveBot(owner, input)
  hub.platformBots.feishu = id
  assert.deepEqual(store.bots.get(id)?.defaultGroupRule, {
    activity: 'mention',
    groupContext: true,
    memory: true,
    participation: 'low',
    cooldown: 3,
    reply: 'auto',
  })
  const reads: string[] = []
  hub.readGroup = async (e) => {
    reads.push(e.chat)
    return [{ speaker: '成员1', text: '讨论记录' + e.chat }]
  }
  await hub.dispatch(event('今天吃什么？', { mention: false }))
  assert.equal(reads.length, 0)
  assert.equal(jobs.length, 0)
  for (const sender of ['owner', 'guest']) {
    const chat = 'new-' + sender
    const question = event('请总结最近的讨论', { sender, chat })
    assert.equal(await hub.dispatch(question), undefined)
    await tick()
    assert.equal(answers.at(-1)?.link.quote, question.id)
    assert.equal(answers.at(-1)?.link.thread, undefined)
    assert.ok(jobs.at(-1)?.prompt.includes('讨论记录' + chat))
  }
  assert.deepEqual(reads, ['new-owner', 'new-guest'])
  assert.deepEqual(store.bots.get(id)?.rules, [])
  assert.match(hub.receive(event('!write 修改配置'))!, /管理员/)
  assert.equal(store.groupRequests.all().length, 0)
  assert.match(hub.receive(event('私聊', { group: false }))!, /未获授权/)
  assert.equal(jobs.length, 2)
})

test('旧个人助手缺少默认规则时补齐，重启和更换应用均保留显式关闭，团队智能体不变', () => {
  const { hub, store, owner, bot } = setup()
  const legacy = { ...bot, id: key(), defaultGroupRule: undefined }
  store.bots.put({ ...legacy, rules: [{ ...bot.rules[0], activity: 'quiet' }] })
  const team = hub.saveBot(owner, { ...legacy, id: '', backend: 'faq', rules: [] })
  const next = new Hub(store)
  next.platformBots.feishu = legacy.id
  assert.equal(store.bots.get(team.id)?.defaultGroupRule, undefined)
  assert.equal(store.bots.get(bot.id)?.defaultGroupRule?.activity, 'quiet')
  assert.equal(next.receive(event('!help')), undefined)
  assert.match(next.receive(event('!help', { chat: 'new' }))!, /总结讨论/)
  next.changePlatform('feishu', bot.id, true)
  assert.equal(store.bots.get(bot.id)?.defaultGroupRule?.activity, 'quiet')
  assert.equal(store.bots.get(legacy.id)?.defaultGroupRule?.activity, 'mention')
  assert.deepEqual(store.bots.get(legacy.id)?.rules, [])
})

test('显式关闭后对所有者和成员都保持静默，不读群历史或新建会话，恢复静默群保留读取授权', async () => {
  const { hub, owner, store, bot, jobs } = setup()
  let reads = 0
  hub.readGroup = async () => {
    reads++
    return []
  }
  const group = { chat: 'new-team', sender: 'owner' }
  assert.equal(hub.receive(event('帮我总结一下', group)), undefined)
  assert.equal(hub.receive(event('提问', { ...group, sender: 'visitor' })), undefined)
  assert.equal(hub.receive(event('!启用群助手', { ...group, mention: false })), undefined)
  assert.deepEqual(store.bots.get(bot.id)?.rules, bot.rules)
  assert.equal(store.sessions.all().length, 0)
  assert.equal(reads, 0)
  assert.equal(jobs.length, 0)
  assert.throws(() => hub.saveBot(owner, { ...bot, users: ['someone'] }), /不能授权团队使用私聊/)

  const rule = { ...bot.rules[0], groupContext: false, reply: 'chat' as const, cooldown: 15 }
  hub.saveBot(owner, { ...bot, rules: [{ ...rule, activity: 'quiet' }] })
  assert.equal(hub.receive(event('提问', { sender: 'owner' })), undefined)
  assert.match(hub.receive(event('!启用群助手', { sender: 'owner' }))!, /不读取近期讨论/)
  assert.deepEqual(store.bots.get(bot.id)?.rules, [rule])
  await hub.dispatch(event('问题'))
  await tick()
  assert.equal(jobs.length, 1)
  assert.equal(reads, 0)
})

test('个人助手默认响应新群的 @，例外优先，历史、话题和写入申请按群隔离', async () => {
  const { hub, owner, bot, store, jobs, answers } = setup()
  const reads: string[] = []
  hub.readGroup = async (e) => {
    reads.push(e.chat)
    return [{ speaker: '成员1', text: e.chat + ' 的讨论' }]
  }
  const policy = { activity: 'mention', reply: 'thread', groupContext: false, cooldown: 0 } as const
  const settings = {
    ...bot,
    defaultGroupRule: policy,
    rules: [
      { ...bot.rules[0], reply: 'chat' as const },
      { ...bot.rules[0], chat: 'quiet', activity: 'quiet' as const },
    ],
  }
  assert.throws(
    () => hub.saveBot(owner, { ...settings, defaultGroupRule: { ...policy, activity: 'all' } }),
    /仅支持/,
  )
  hub.saveBot(owner, settings)
  await hub.dispatch(event('路过', { chat: 'first', mention: false }))
  await hub.dispatch(event('不回复', { chat: 'quiet' }))
  assert.equal(jobs.length, 0)
  await hub.dispatch(event('第一问', { chat: 'first', root: 'one' }))
  await tick()
  await hub.dispatch(event('第二问', { chat: 'second', root: 'two' }))
  await tick()
  assert.equal(store.bots.get(bot.id)?.rules.length, 2)
  assert.deepEqual(reads, [])
  assert.deepEqual(
    answers.map((a) => a.link.thread),
    ['one', 'two'],
  )
  assert.notEqual(jobs[0].session, jobs[1].session)
  assert.doesNotMatch(JSON.stringify(jobs[1]), /第一问|PRIVATE_/)
  await hub.dispatch(event('讨论总结'))
  await tick()
  assert.deepEqual(reads, ['team'])
  assert.equal(answers[2].link.thread, undefined)
  await hub.dispatch(event('!write 修改清单', { chat: 'first', sender: 'owner' }))
  await tick()
  const [request] = store.groupRequests.all()
  assert.ok(validReview(hub, request))
  hub.saveBot(owner, { ...settings, name: '新名称' })
  assert.equal(store.groupRequests.all().length, 1)
  const first = { chat: 'first', sender: 'owner' }
  assert.match(hub.receive(event('!关闭群助手', first))!, /已关闭/)
  assert.equal(store.groupRequests.all().length, 0)
  assert.equal(validReview(hub, request), false)
  assert.match(hub.receive(event('!恢复默认', { chat: 'first' }))!, /所有者/)
  await hub.dispatch(event('静默', { chat: 'first' }))
  assert.equal(jobs.length, 3)
  await hub.dispatch(event('未受影响', { chat: 'second' }))
  await tick()
  assert.equal(jobs.length, 4)
  assert.match(hub.receive(event('!恢复默认', first))!, /已恢复默认/)
  await hub.dispatch(event('恢复后', { chat: 'first' }))
  await tick()
  assert.equal(jobs.length, 5)
  assert.equal(store.bots.get(bot.id)?.rules.length, 2)
  hub.saveBot(owner, { ...settings, defaultGroupRule: undefined })
  await hub.dispatch(event('已关闭', { chat: 'second' }))
  assert.equal(jobs.length, 5)
  await hub.dispatch(event('例外仍有效'))
  await tick()
  assert.equal(jobs.length, 6)
  hub.saveBot(owner, settings)
  hub.changePlatform('feishu', bot.id, true)
  assert.deepEqual(store.bots.get(bot.id)?.defaultGroupRule, policy)
  assert.deepEqual(store.bots.get(bot.id)?.rules, [])
})

test('默认规则的更新检查不依赖例外列表，切换飞书应用保留默认规则', async (t) => {
  const { hub, store, bot, owner } = setup()
  hub.saveBot(owner, { ...bot, rules: [] })
  const app = appFor(hub)
  t.after(() => app.close())
  const cookies = { egri: store.ticket(owner.id) }
  const save = (payload: object) => app.inject({ url: '/api/bot', method: 'POST', cookies, payload })
  const edit = { ...bot, rules: [], previousRules: [], previousDefaultGroupRule: bot.defaultGroupRule }
  const policy = { activity: 'mention', reply: 'thread', groupContext: true }
  for (const invalid of [
    { summaryDays: 0 },
    { summaryDays: 31 },
    { summaryLimit: 201 },
    { summaryLimit: 1.5 },
  ]) {
    assert.equal((await save({ ...edit, defaultGroupRule: { ...policy, ...invalid } })).statusCode, 400)
    assert.equal((await save({ ...edit, rules: [{ ...bot.rules[0], ...invalid }] })).statusCode, 400)
  }
  assert.equal((await save({ ...edit, defaultGroupRule: { ...policy, chat: '*' } })).statusCode, 400)
  assert.equal((await save({ ...edit, defaultGroupRule: policy })).statusCode, 200)
  assert.equal((await save(edit)).statusCode, 409)
  assert.equal(
    (await save({ ...edit, defaultGroupRule: policy, previousDefaultGroupRule: policy })).statusCode,
    200,
  )
  assert.ok(!('previousDefaultGroupRule' in store.bots.get(bot.id)!))
  hub.changePlatform('feishu', bot.id, true)
  assert.deepEqual(store.bots.get(bot.id)?.defaultGroupRule, policy)
})

test('撤销默认群问答后，正在读取的群历史不进入模型，也不投递结果', async () => {
  const { hub, store, bot, owner, answers, jobs } = setup()
  let finish!: () => void
  hub.readGroup = () =>
    new Promise((resolve) => {
      finish = () => resolve([{ speaker: 'A', text: '引文' }])
    })
  hub.saveBot(owner, {
    ...bot,
    rules: [],
    defaultGroupRule: { activity: 'mention', reply: 'thread', groupContext: true },
  })
  await hub.dispatch(event('总结'))
  assert.equal(store.sessions.jobs().length, 1)
  hub.saveBot(owner, { ...bot, rules: [] })
  finish()
  await tick()
  assert.equal(store.sessions.jobs().length, 0)
  assert.equal(answers.length, 0)
  assert.equal(jobs.length, 0)
})

test('飞书开关指令先于网页保存时，旧表单不能撤销或恢复该群授权', async (t) => {
  const { hub, owner, store, bot } = setup()
  const app = appFor(hub)
  t.after(() => app.close())
  const cookies = { egri: store.ticket(owner.id) }
  const save = (payload: object) => app.inject({ url: '/api/bot', method: 'POST', cookies, payload })
  const edit = {
    ...bot,
    name: '新名称',
    previousRules: bot.rules,
    previousDefaultGroupRule: bot.defaultGroupRule,
  }
  const group = { chat: 'new-team', sender: 'owner' }
  hub.receive(event('!启用群助手', group))
  assert.equal((await save(edit)).statusCode, 409)
  const latest = store.bots.get(bot.id)!
  assert.equal(latest.rules.length, 2)
  const current = {
    ...latest,
    previousRules: latest.rules,
    previousDefaultGroupRule: latest.defaultGroupRule,
  }
  assert.equal((await save(current)).statusCode, 200)
  assert.ok(!('previousRules' in store.bots.get(bot.id)!))
  hub.receive(event('!关闭群助手', group))
  assert.equal((await save(current)).statusCode, 409)
  assert.equal((await save(latest)).statusCode, 409)
  const muted = store.bots.get(bot.id)!
  assert.equal(muted.rules.find((r) => r.chat === group.chat)?.activity, 'quiet')
  hub.saveBot(owner, { ...muted, defaultGroupRule: { activity: 'mention', reply: 'thread' } })
  assert.equal(hub.receive(event('!help', group)), undefined)
  hub.receive(event('!恢复默认', group))
  assert.match(hub.receive(event('!help', group))!, /总结讨论/)
  assert.deepEqual(store.bots.get(bot.id)?.rules, bot.rules)
})

test('只有所有者可以开关群问答，禁止开发指令、群内审批和被停用的成员', async () => {
  const { hub, owner, store, bot, jobs } = setup()
  const other = { chat: 'other' }
  assert.match(hub.receive(event('!启用群助手', other))!, /所有者/)
  assert.equal(store.bots.get(bot.id)!.rules.length, 1)
  assert.match(hub.receive(event('!启用群助手', { ...other, sender: 'owner' }))!, /已启用/)
  assert.equal(store.bots.get(bot.id)!.rules.length, 2)
  assert.equal(hub.receive(event('!id', other)), '群 ID：other')
  for (const text of ['!approve', '!use x', '!dev codex test', '!egri bot all chat', '!list', '!stop']) {
    assert.match(hub.receive(event(text, other))!, /不可在群/)
  }
  hub.saveMember(owner, {
    id: '',
    name: '禁用',
    role: 'member',
    enabled: false,
    ids: { feishu: 'disabled' },
  })
  await hub.dispatch(event('提问', { sender: 'disabled' }))
  assert.equal(jobs.length, 0)
  assert.equal(store.sessions.all().length, 0)
  assert.match(hub.receive(event('!关闭群助手', { ...other, sender: 'owner' }))!, /已关闭/)
  await hub.dispatch(event('提问', other))
  assert.equal(jobs.length, 0)
  assert.throws(
    () => hub.saveBot(owner, { ...bot, rules: [{ ...bot.rules[0], activity: 'all' }] }),
    /仅支持/,
  )
})

test('历史不可用时明确说明，关闭上下文不读历史，撤销群权限后丢弃未完成结果', async () => {
  const { hub, owner, bot, answers, jobs } = setup()
  hub.personal = async (job) => {
    jobs.push(job)
    const discussion = JSON.parse(job.prompt).question === '总结群聊'
    return { answer: '答复', assistantCalls: { egri_reply: { discussion } } }
  }
  let reads = 0
  hub.readGroup = async () => {
    reads++
    throw Error('private')
  }
  await hub.dispatch(event('总结群聊'))
  await tick()
  assert.match(answers[0].text, /无法读取/)
  assert.equal(jobs.length, 1)
  hub.saveBot(owner, { ...bot, rules: [{ ...bot.rules[0], groupContext: false }] })
  await hub.dispatch(event('总结群聊'))
  await tick()
  assert.match(answers[1].text, /未启用/)
  assert.equal(reads, 1)
  await hub.dispatch(event('请总结以下文字：发布检查通过。'))
  await tick()
  assert.equal(reads, 1)
  assert.equal(jobs.length, 3)
  assert.deepEqual(JSON.parse(jobs[2].prompt).history, [])
  hub.saveBot(owner, bot)
  let finish!: () => void
  hub.readGroup = () =>
    new Promise((resolve) => {
      finish = () => resolve([{ speaker: '成员', text: '历史' }])
    })
  await hub.dispatch(event('总结群聊'))
  assert.equal(await hub.dispatch(event('等待中的第二条')), undefined)
  hub.saveBot(owner, { ...bot, rules: [] })
  finish()
  await tick()
  assert.equal(jobs.length, 3)
  assert.equal(answers.length, 3)
})

test('群写入按真实发件人授权，群会话的所有者和模型输出均不能代替管理员', async () => {
  const { hub, store, owner, bot, jobs, answers } = setup()
  for (const role of ['member', 'dev'] as const) {
    hub.saveMember(owner, { ...owner, id: '', role, ids: { feishu: role } })
  }
  for (const sender of ['guest', 'member', 'dev']) {
    assert.doesNotMatch(hub.receive(event('!help', { sender }))!, /!write/)
    assert.match((await hub.dispatch(event('!write 修改配置', { sender })))!, /管理员/)
  }
  assert.equal(jobs.length, 0)
  hub.personal = async () => ({ assistantCalls: { egri_reply: { action: 'write' } } })
  await hub.dispatch(event('请帮我修改配置', { sender: 'dev' }))
  await tick()
  assert.match(answers.at(-1)!.text, /管理员/)
  assert.equal(store.groupRequests.all().length, 0)
  const { id } = hub.saveMember(owner, { ...owner, id: '', ids: { feishu: 'other' } })
  await hub.dispatch(event('!write 修改配置', { sender: 'other' }))
  await tick()
  const [request] = store.groupRequests.all()
  assert.equal(request.applicant, id)
  assert.equal(store.groupPending(bot.id), 1)
  assert.ok(validReview(hub, request))
  assert.ok(!validReview(hub, { ...request, applicant: undefined }))
  hub.saveMember(owner, { ...owner, id, role: 'dev', ids: { feishu: 'other' } })
  assert.equal(store.groupPending(bot.id), 0)
  assert.equal(store.groupRequests.all().length, 0)
  assert.ok(!validReview(hub, request))
})

test('群写入申请只允许本机所有者审核，批准仅转草稿，过期、已处理、撤权和换应用均失效', async (t) => {
  const { hub, store, owner, bot, jobs, answers } = setup()
  const directory = realpathSync(tmpdir())
  let runs = 0
  const runtime = new Runtime(store, {
    roots: [directory],
    files: { claude: 'test' },
    run: async () => {
      runs++
      throw Error('不应执行')
    },
  })
  const app = appFor(hub, { runtime })
  t.after(() => app.close())
  const other = hub.saveMember(owner, { id: '', name: '另一管理员', role: 'admin', enabled: true, ids: {} })
  const cookies = { egri_native: store.ticket(owner.id) }
  const otherCookies = { egri_native: store.ticket(other.id) }
  const list = async (auth = cookies) => app.inject({ url: '/api/group-requests', cookies: auth })
  const decide = async (payload: object, auth = cookies) =>
    app.inject({ url: '/api/group-decision', method: 'POST', cookies: auth, payload })
  await hub.dispatch(event('!write 修改配置', { sender: 'owner' }))
  await tick()
  assert.match(answers[0].text, /尚未执行/)
  assert.equal(jobs.length, 0)
  const [request] = store.groupRequests.all()
  assert.equal(request.question, '修改配置')
  assert.equal((await list(otherCookies)).statusCode, 403)
  assert.equal((await list()).json().items.length, 1)
  assert.equal((await decide({ id: request.id, action: 'reject' }, otherCookies)).statusCode, 403)
  const { id: target } = runtime.request({ op: 'spawn', agent: 'claude', id: 'local', directory }) as {
    id: string
  }
  const approval = { id: request.id, action: 'draft', target, text: '审核后的写入' }
  const privateEvent = { sender: 'owner', chat: 'dm', group: false }
  await hub.dispatch(event('!use ' + target, privateEvent))
  assert.equal((await decide(approval)).statusCode, 403)
  await hub.dispatch(event('!leave', privateEvent))
  assert.equal((await decide(approval)).statusCode, 200)
  assert.equal((await decide(approval)).statusCode, 409)
  assert.equal(runs, 0)
  assert.equal(runtime.detail(target).messages.length, 0)
  hub.personal = async (job) => {
    jobs.push(job)
    return { assistantCalls: { egri_reply: { action: 'write' } }, usage: { output: 12 } }
  }
  await hub.dispatch(event('请帮我修改代码', { sender: 'owner' }))
  await tick()
  assert.equal(jobs.length, 1)
  assert.equal(store.history(jobs[0].session).at(-1)?.usage?.output, 12)
  const [natural] = store.groupRequests.all()
  const saved = runtime.detail(target).reviewDraft!
  assert.equal(saved.text, approval.text)
  assert.equal((await decide({ ...approval, id: natural.id })).statusCode, 409)
  assert.equal(store.groupRequests.all().length, 1)
  const edit = { op: 'reviewDraft', id: target, revision: saved.revision }
  runtime.request({ ...edit, text: '再次修改' })
  const changed = runtime.detail(target).reviewDraft!
  assert.equal(changed.text, '再次修改')
  assert.throws(() => runtime.request(edit), /已更新/)
  assert.throws(
    () => runtime.request({ op: 'send', id: target, reviewRevision: saved.revision, text: '过期' }),
    /已更新/,
  )
  assert.deepEqual(runtime.detail(target).reviewDraft, changed)
  runtime.request({ ...edit, revision: changed.revision })
  assert.equal(runtime.detail(target).reviewDraft, undefined)
  assert.equal(runs, 0)
  assert.equal((await decide({ id: natural.id, action: 'reject' })).statusCode, 200)
  hub.personal = async () => ({ assistantCalls: { egri_reply: { action: 'write' } } })
  await hub.dispatch(event('请把这个改好', { sender: 'owner' }))
  await tick()
  assert.equal(store.groupRequests.all()[0].question, '请把这个改好')
  hub.saveBot(owner, { ...bot, rules: [] })
  assert.equal(store.groupRequests.all().length, 0)
  hub.saveBot(owner, bot)
  store.groupRequests.put({ ...request, created: Date.now() - 8 * 86400000 })
  assert.equal((await decide(approval)).statusCode, 409)
  store.cleanup()
  assert.equal(store.groupRequests.all().length, 0)
  store.groupRequests.put(request)
  hub.changePlatform('feishu', bot.id, true)
  assert.equal(store.groupRequests.all().length, 0)
  assert.equal(store.bots.get(bot.id)!.rules.length, 0)
})

test('飞书只拉取一个时间窗口，过滤跨群、旧消息、已撤回、重复、指令和其他话题，屏蔽身份', async () => {
  const now = Date.now() - 500
  const row = (text: string) => ({
    message_id: key(),
    chat_id: 'team',
    create_time: String(now - 1000),
    msg_type: 'text',
    sender: { id: 'alice', sender_type: 'user', id_type: 'open_id' },
    body: { content: JSON.stringify({ text }) },
  })
  const first = row('第一条')
  const second = {
    ...row('@_one 第二条'),
    mentions: [{ key: '@_one', id: 'ou_user', id_type: 'open_id', name: 'Alice' }],
  }
  const thread = { ...row('话题内容'), thread_id: 'thread', root_id: 'root' }
  const evt = fromFeishu(
    {
      sender: { sender_type: 'user', sender_id: { open_id: 'guest' } },
      message: {
        message_id: 'current',
        message_type: 'text',
        chat_id: 'team',
        chat_type: 'group',
        root_id: 'root',
        thread_id: 'thread',
        create_time: String(now),
        mentions: [{ id: { open_id: 'bot' }, key: '@_bot' }],
        content: JSON.stringify({ text: '@_bot 总结' }),
      },
    },
    'bot',
  )!
  const signal = new AbortController().signal
  const calls: unknown[] = []
  const read = feishuHistory(
    {
      async list(req) {
        calls.push(req?.params)
        return {
          data: {
            items: [
              { ...row('当前'), message_id: evt.id },
              { ...row('跨群'), chat_id: 'other' },
              { ...row('其他话题'), root_id: 'other', thread_id: 'different' },
              { ...row('未来'), create_time: String(now + 1) },
              { ...row('超过一天'), create_time: String(now - 86400001) },
              { ...row('删除'), deleted: true },
              { ...row('图片'), msg_type: 'image' },
              { ...row('机器人'), sender: { ...first.sender, sender_type: 'app' } },
              row('!write 改动'),
              thread,
              second,
              first,
              first,
            ],
          },
        }
      },
    },
    signal,
  )
  assert.deepEqual(await read(evt, signal), [{ speaker: '成员1', text: '话题内容' }])
  assert.deepEqual(await read({ ...evt, threadId: undefined, root: undefined }, signal), [
    { speaker: '成员1', text: '第一条' },
    { speaker: '成员1', text: '@成员 第二条' },
  ])
  assert.deepEqual(calls, [
    { container_id_type: 'thread', container_id: 'thread', sort_type: 'ByCreateTimeDesc', page_size: 50 },
    {
      container_id_type: 'chat',
      container_id: 'team',
      sort_type: 'ByCreateTimeDesc',
      page_size: 50,
      start_time: String(Math.floor((now - 86400000) / 1000)),
      end_time: String(Math.ceil(now / 1000)),
    },
  ])
  await assert.rejects(read({ ...evt, mention: false }, signal))
  await assert.rejects(read(evt, AbortSignal.abort()))
  assert.equal(calls.length, 2)
  await assert.rejects(
    feishuHistory(
      {
        async list() {
          return { code: 1 }
        },
      },
      signal,
    )(evt, signal),
  )
  const bounded = feishuHistory(
    {
      async list() {
        return { data: { items: Array.from({ length: 50 }, () => row('a'.repeat(2000))) } }
      },
    },
    signal,
  )
  const diagnostic = 'x'.repeat(8200) + ' 事件 RT9551 正常 ' + 'z'.repeat(5000)
  const relevant = feishuHistory(
    {
      async list() {
        return {
          data: {
            items: [
              ...Array.from({ length: 8 }, (_, i) => row('无关讨论' + i)),
              { ...row('RT9551 跨群信息'), chat_id: 'another' },
              row(diagnostic + '\nACCESS_TOKEN=privatevalue'),
            ],
          },
        }
      },
    },
    signal,
  )
  const matches = await relevant(event('RT9551'), signal)
  assert.equal(matches.length, 5)
  assert.match(matches[0].text, /RT9551 正常/)
  assert.ok(matches[0].text.length <= 4800)
  assert.doesNotMatch(JSON.stringify(matches), /跨群|privatevalue/)
  const lines = await bounded(event('总结'), signal)
  assert.equal(lines.length, 24)
  assert.equal(lines[0].text.length, 2000)
  let callsForSummary = 0
  const expanded = feishuHistory(
    {
      async list() {
        callsForSummary++
        return {
          data: {
            items: Array.from({ length: 50 }, (_, n) => row('记录-' + callsForSummary + '-' + n)),
            has_more: true,
            page_token: 'next-' + callsForSummary,
          },
        }
      },
    },
    signal,
  )
  const full = await expanded(event('总结'), signal, false, { days: 1, limit: 201 })
  assert.equal(full.length, 200)
  assert.equal(callsForSummary, 4)
  assert.equal(full[0].text, '记录-4-49')
  assert.equal(full.at(-1)?.text, '记录-1-0')
  const excerpt = { groupChars: 1000, groupLineChars: 250 }
  for (const summary of [undefined, { days: 3, limit: 100 }]) {
    const compact = await bounded(event('总结'), signal, false, summary, excerpt)
    assert.ok(compact.length > 0)
    assert.ok(compact.every((line) => line.text.length > 0 && line.text.length <= 250))
    assert.ok(compact.map((line) => line.text).join('').length <= 1000)
  }
})

test('同话题引用优先保留，按时间排序且回复关系只在本轮可见，不扩大单页和文本预算', async () => {
  const { hub, jobs, store } = setup()
  const now = Date.now()
  const row = (id: string, text: string, parent?: string) => ({
    message_id: id,
    chat_id: 'team',
    thread_id: 'thread',
    root_id: 'root',
    parent_id: parent,
    create_time: String(now - 1000),
    msg_type: 'text',
    sender: { id: 'hidden-id', sender_type: 'user', id_type: 'open_id' },
    body: { content: JSON.stringify({ text }) },
  })
  const items = [
    row('recent', '确认回滚', 'private-anchor'),
    ...Array.from({ length: 35 }, (_, i) => row('item' + i, '无关讨论' + i)),
    row('private-anchor', '请先回滚。'),
    row('private-anchor', '重复内容'),
  ]
  let calls = 0
  hub.readGroup = feishuHistory(
    {
      async list() {
        calls++
        return { data: { items } }
      },
    },
    new AbortController().signal,
  )
  const source = event('这个决定是什么？', {
    threadId: 'thread',
    root: 'root',
    parent: 'private-anchor',
    created: now,
  })
  await hub.dispatch(source)
  await tick()
  assert.equal(calls, 1)
  const { history } = JSON.parse(jobs[0].prompt)
  assert.equal(history.length, 30)
  assert.deepEqual(history[0], { speaker: '成员1', text: '请先回滚。', quoted: true })
  assert.deepEqual(history.at(-1), { speaker: '成员1', text: '确认回滚', replyTo: 1 })
  assert.doesNotMatch(jobs[0].prompt, /hidden-id|private-anchor|重复内容/)
  assert.doesNotMatch(JSON.stringify(store.history(jobs[0].session)), /请先回滚|无关讨论/)
  items.splice(
    0,
    items.length,
    ...Array.from({ length: 15 }, (_, i) => row('long' + i, '字'.repeat(1500))),
    row('private-anchor', '引'.repeat(1600)),
  )
  const lines = await hub.readGroup(source, new AbortController().signal)
  assert.equal(lines[0].quoted, true)
  assert.equal(lines[0].text.length, 1600)
  assert.equal(
    lines.reduce((n, line) => n + line.text.length, 0),
    24100,
  )
})

test('只有引用 ID 时不会混入其他群消息，引用不可见时不拿同群闲聊代替', async () => {
  const { hub, jobs } = setup()
  const row = {
    message_id: 'reference',
    chat_id: 'team',
    create_time: String(Date.now() - 500),
    msg_type: 'text',
    sender: { id: 'guest', sender_type: 'user', id_type: 'open_id' },
    body: { content: JSON.stringify({ text: '引用原文' }) },
  }
  const items = [{ ...row, message_id: 'other' }, row]
  const signal = new AbortController().signal
  hub.readGroup = feishuHistory(
    {
      async list() {
        return { data: { items } }
      },
    },
    signal,
  )
  const source = event('这条怎么理解？', { parent: 'reference' })
  assert.deepEqual(await hub.readGroup(source, signal), [
    { speaker: '提问者', text: '引用原文', quoted: true },
  ])
  items[1] = { ...row, chat_id: 'other-chat' }
  await hub.dispatch(source)
  await tick()
  const prompt = JSON.parse(jobs[0].prompt)
  assert.equal(prompt.scope, '引用消息')
  assert.equal(prompt.reference, '引用不可见')
  assert.deepEqual(prompt.history, [])
  items[1] = { ...row, thread_id: 'thread', root_id: 'conflicting' } as typeof row
  assert.deepEqual(await hub.readGroup({ ...source, threadId: 'thread', root: 'root' }, signal), [])
  assert.deepEqual(await hub.readGroup(source, signal), [])
  assert.deepEqual(await hub.readGroup({ ...source, root: 'conflicting' }, signal), [])
})

test('消息记录在工作台之外按归属和权限分页，仅显式选中才读取原文', async (t) => {
  const { hub, store, owner, bot } = setup()
  const app = appFor(hub)
  t.after(() => app.close())
  const other = hub.saveMember(owner, { id: '', name: '他人', role: 'admin', enabled: true, ids: {} })
  const web = hub.create(owner, { bot: bot.id })
  for (let i = 0; i < 145; i++) {
    store.sessions.put({
      ...web,
      id: key(),
      inbox: 'feishu',
      updated: i,
      title: '来信' + i,
    })
  }
  const cookies = { egri: store.ticket(owner.id) }
  const url = '/api/platform-history'
  const first = (await app.inject({ url, cookies })).json()
  assert.equal(first.more, true)
  assert.equal(first.records.length, 12)
  assert.equal(first.records[0].title, '来信144')
  assert.equal((await app.inject({ url: url + '?page=1', cookies })).json().records[0].title, '来信132')
  assert.equal((await app.inject({ url: url + '?platform=unknown', cookies })).statusCode, 400)
  assert.equal(
    (await app.inject({ url: url + '?page=12&platform=feishu', cookies })).json().records.length,
    1,
  )
  assert.equal(
    (await app.inject({ url, cookies: { egri: store.ticket(other.id) } })).json().records.length,
    0,
  )
  const { id } = first.records[0]
  store.add(id, { role: 'user', body: '来信正文' })
  const state = hub.view(owner)
  assert.equal(state.sessions.length, 1)
  assert.equal(state.selected, web.id)
  assert.deepEqual(state.messages, [])
  const detail = hub.view(owner, id)
  assert.equal(detail.messages[0].body, '来信正文')
  assert.deepEqual(entries(detail), entries(state))
  hub.saveBot(owner, { ...bot, enabled: false })
  assert.equal((await app.inject({ url, cookies })).json().records.length, 0)
})

test('前三个群并行，额外的 @ 排队回复原话题，追问不受主动参与冷却限制', async () => {
  const { hub, store, owner, bot, answers } = setup()
  const rules = ['one', 'two', 'three', 'four'].map((chat) => ({
    ...bot.rules[0],
    chat,
    cooldown: 3,
    groupContext: false,
  }))
  hub.saveBot(owner, { ...bot, rules })
  let calls = 0
  let release!: () => void
  const barrier = new Promise<void>((resolve) => {
    release = resolve
  })
  hub.personal = async () => {
    calls++
    await barrier
    return { answer: '好了' }
  }
  for (const rule of rules)
    await hub.inbound(event('提问', { chat: rule.chat, root: 'topic-' + rule.chat }))
  assert.equal(calls, 3)
  assert.equal(store.sessions.jobs().length, 3)
  assert.equal(answers.length, 0)
  release()
  await tick()
  assert.equal(store.sessions.jobs().length, 0)
  assert.equal(calls, 4)
  assert.equal(answers.at(-1)!.link.thread, 'topic-four')
  await hub.inbound(event('追问', { chat: 'one', root: 'follow-up' }))
  await tick()
  assert.equal(answers.at(-1)!.link.thread, 'follow-up')
  assert.equal(answers.at(-1)!.text, '好了')
  assert.equal(calls, 5)
})

test('群写入草稿与目标会话一起跨重启恢复，提交失败可重试，排队接收后才移除', async (t) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'egri-review-')))
  const file = join(directory, 'data.sqlite'),
    token = secret()
  const { hub, store, owner } = setup(new Store(file, token))
  const options = { roots: [directory], files: { claude: 'test' } }
  const runtime = new Runtime(store, options)
  const app = appFor(hub, { runtime })
  await hub.dispatch(event('!write 改配置', { sender: 'owner' }))
  await tick()
  const req = store.groupRequests.all()[0]
  const { id } = runtime.request({ op: 'spawn', agent: 'claude', id: 'local', directory }) as { id: string }
  const result = await app.inject({
    method: 'POST',
    url: '/api/group-decision',
    cookies: { egri_native: store.ticket(owner.id) },
    payload: { id: req.id, action: 'draft', target: id, text: '已审核' },
  })
  assert.equal(result.statusCode, 200)
  await app.close()
  store.db.close()
  const reopened = new Store(file, token)
  let release!: () => void
  const block = new Promise<void>((done) => {
    release = done
  })
  const next = new Runtime(reopened, {
    ...options,
    run: async () => {
      await block
      return undefined
    },
  })
  t.after(async () => {
    release()
    await next.shutdown()
    reopened.db.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const saved = next.detail(id).reviewDraft!
  assert.equal(saved.text, '已审核')
  assert.equal(next.detail(id).messages.length, 0)
  assert.equal(reopened.groupRequests.all().length, 0)
  const send = { op: 'send', id, text: saved.text, reviewRevision: saved.revision }
  assert.throws(() => next.request({ ...send, fullAccess: true }), /权限/)
  assert.deepEqual(next.detail(id).reviewDraft, saved)
  await next.request({ op: 'send', id, text: '其他任务' })
  await next.request({ ...send, delivery: 'queue' })
  assert.equal(next.detail(id).reviewDraft, undefined)
  assert.equal(next.detail(id).queue?.items[0].text, saved.text)
  assert.throws(() => next.request({ ...send, delivery: 'queue' }), /已更新/)
})

test('群聊自然语言的修改意图由本轮判断，改写文案不提交申请，真正的写入仍检查发件人', async (t) => {
  const { hub, store, answers, jobs, owner, bot } = setup()
  t.after(async () => {
    await hub.close()
    store.db.close()
  })
  hub.personal = async (job) => {
    jobs.push(job)
    return jobs.length === 1
      ? { answer: '今晚十点发布。' }
      : { assistantCalls: { egri_reply: { action: 'write' } } }
  }
  await hub.dispatch(event('请修改这句话，使它简洁一点，今晚十点我们将进行发布'))
  await tick()
  assert.equal(answers[0].text, '今晚十点发布。')
  await hub.dispatch(event('请修改部署配置'))
  await tick()
  assert.match(answers[1].text, /管理员/)
  assert.equal(store.groupRequests.all().length, 0)
  await hub.dispatch(event('把上次那个改动落到仓库里吧', { sender: 'owner' }))
  await tick()
  assert.equal(jobs.length, 3)
  assert.equal(store.groupRequests.all().length, 1)
  assert.match(answers[2].text, /尚未执行/)
  const s = hub.create(owner, { bot: bot.id })
  const activity = webActivity(hub, owner, s)
  assert.equal(activity?.match(/写入申请/g)?.length, 1)
  assert.doesNotMatch(activity!, /修改部署|仓库|今晚十点/)
  hub.personal = async () => ({ answer: '{"action":"reply","answer":"[[WRITE_REQUEST]]"}' })
  await hub.dispatch(event('解释写入协议，不做操作', { sender: 'owner' }))
  await tick()
  assert.equal(store.groupRequests.all().length, 1)
  assert.doesNotMatch(answers[3].text, /WRITE_REQUEST/)
})
