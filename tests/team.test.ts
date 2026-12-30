import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FeishuOutbox } from '../server/feishu-outbox.ts'
import { currentReply, replyOrigin } from '../server/feishu-replies.ts'
import { teamFixture } from './team-fixture.ts'
import { profile, Store, secret } from '../server/store.ts'
import { teamInput } from '../server/team-index.ts'
import { remoteAccess } from '../server/permissions.ts'

test('G1 管理、咨询与开发独立授权，旧票据、越权分配、私有配置不可用', async (t) => {
  const { editor, one, two, owner, a, b, hub, app, store, cookies, post, read, close } = teamFixture()
  t.after(close)
  hub.personal = async () => ({ answer: '不可见' })
  const personal = hub.saveBot(owner, {
    id: '',
    name: '私有',
    backend: 'personal',
    users: [],
    enabled: true,
    rules: [],
    skills: [],
    prompt: '',
  }).id
  const old = cookies(editor)
  const state = (await app.inject({ url: '/api/state', cookies: old })).json()
  assert.deepEqual(state.managedBots, [{ id: a, name: '青松' }])
  for (const key of ['agents', 'projects', 'members', 'bots', 'sessions']) assert.deepEqual(state[key], [])
  for (const [id, bot] of [
    [editor, b],
    [one, a],
    [two, b],
    [editor, personal],
  ])
    assert.equal((await app.inject({ url: '/api/team?bot=' + bot, cookies: cookies(id) })).statusCode, 403)
  assert.equal((await post(editor, 'create', { bot: a })).statusCode, 403)
  assert.equal((await post(editor, 'create', { agent: 'claude', project: 'x' })).statusCode, 403)
  assert.equal((await post(editor, 'bot', store.bots.get(a)!)).statusCode, 403)
  const settings = await read(editor)
  assert.deepEqual(
    settings.members.map((m) => m.id),
    [one],
  )
  assert.deepEqual(
    settings.groups.map((g) => g.chat),
    ['groupA'],
  )
  const change = (fields: object) =>
    post(editor, 'team', { bot: a, revision: settings.revision, ...fields })
  assert.equal((await change({ action: 'members', users: [two] })).statusCode, 403)
  assert.equal(
    (await change({ action: 'groups', chat: 'groupB', activity: 'quiet', reply: 'auto' })).statusCode,
    403,
  )
  assert.equal(
    (await change({ action: 'configure', name: '新名称', context: 'short', backend: 'personal' }))
      .statusCode,
    400,
  )
  assert.equal((await change({ action: 'members', users: [] })).statusCode, 200)
  assert.equal((await post(one, 'create', { bot: a })).statusCode, 403)
  assert.equal((await change({ action: 'members', users: [one] })).statusCode, 409)
  const stale = profile(store.accounts.get(editor)!)
  hub.saveMember(owner, { ...stale, botGrants: [] })
  assert.equal((await app.inject({ url: '/api/team?bot=' + a, cookies: old })).statusCode, 401)
  assert.equal((await change({ action: 'members', users: [one] })).statusCode, 403)
  assert.equal((await post('admin', 'member', { member: stale })).statusCode, 409)
  assert.equal(
    (
      await post('admin', 'member', {
        member: {
          ...profile(store.accounts.get(editor)!),
          botGrants: [{ ...stale.botGrants![0], bot: personal }],
        },
      })
    ).statusCode,
    400,
  )
})
test('开发者按项目、模型和编辑范围授权，撤权后禁止认领、回传和读取', async (t) => {
  const { hub, dev, owner, store, post, close } = teamFixture()
  t.after(close)
  const actor = () => profile(store.accounts.get(dev)!)
  const model = 'auto/deepseek-v4.1-flash-1214'
  const worker = {
    host: 'isolated',
    agents: ['codex' as const],
    projects: ['alpha', 'beta'].map((name) => ({ name, branch: 'main' })),
    models: { codex: [{ id: model, efforts: [] }] },
  }
  hub.claim('dev', worker)
  assert.deepEqual(
    hub.view(actor()).projects.map((p) => p.name),
    ['alpha'],
  )
  const create = (project: string, mode = 'review', id = model) =>
    post(dev, 'create', { project, agent: 'codex', settings: { mode, model: id } })
  for (const r of [
    await create('beta'),
    await create('alpha', 'edit'),
    await create('alpha', 'review', 'other'),
  ])
    assert.equal(r.statusCode, 403)
  const ok = await create('alpha')
  assert.equal(ok.statusCode, 200, ok.body)
  const id = ok.json().id
  for (const op of ['files', 'send', 'decide', 'change']) assert.equal(remoteAccess(actor(), { op }), false)
  const postJob = () => hub.post(hub.get(actor(), id), '只读')
  postJob()
  const job = hub.claim('dev', worker)!
  assert.ok(job)
  hub.saveMember(owner, { ...actor(), projectGrants: [] })
  hub.finish(id, job.id, { answer: '未授权结果' })
  assert.equal(hub.pulse('dev', id, job.id), false)
  assert.ok(!store.history(id).some((m) => m.body.includes('未授权结果')))
  assert.throws(() => hub.get(actor(), id))
  assert.equal(hub.claim('dev', worker), undefined)
})
test('双人审核、并发冲突、退回修订、旧索引隔离、回滚与下线', async (t) => {
  const { hub, store, a, editor, one, post, draft, read, transition, publish, close } = teamFixture()
  t.after(close)
  const session = hub.create(store.accounts.get(one)!, { bot: a })
  const lookup = () => teamInput(store, session, store.bots.get(a)!, '雪松演练在哪里')
  await draft('指引', '雪松演练在南京')
  assert.equal(lookup(), undefined)
  const item = (await read(editor)).assets[0]
  await transition('指引', 'submit', editor)
  assert.equal(
    (
      await post(editor, 'team', {
        bot: a,
        revision: item.revision,
        action: 'transition',
        asset: item.id,
        step: 'submit',
        version: 1,
      })
    ).statusCode,
    409,
  )
  await transition('指引', 'approve', editor, 1, 403)
  await transition('指引', 'reject')
  assert.equal(lookup(), undefined)
  await publish('指引', '# 记录\n雪松演练在杭州')
  assert.match(lookup()!.answer, /杭州/)
  hub.post(session, '雪松演练在哪里')
  await wait(320)
  assert.match(store.history(session.id).at(-1)!.body, /杭州[\s\S]*v2 第 1 行/)
  await publish('指引', '雪松演练在上海')
  assert.deepEqual(
    store.history(session.id).map((m) => m.role),
    ['user'],
  )
  assert.doesNotMatch(lookup()!.answer, /杭州/)
  await transition('指引', 'rollback', 'admin', 2)
  assert.match(lookup()!.answer, /杭州/)
  await transition('指引', 'withdraw', 'admin', 2)
  assert.equal(lookup(), undefined)
  assert.equal((await read('admin')).events[0].action, 'withdraw')
})
test('两群、两名成员和两个机器人隔离，撤权丢弃延迟结果，私有答复不能直接发布', async (t) => {
  const { hub, store, one, two, a, b, editor, post, publish, read, close } = teamFixture()
  t.after(close)
  await publish('群资料', '雪松群资料G-A', 'knowledge', ['groupA'], false)
  await publish('问答', '雪松私聊内容', 'knowledge')
  await publish('格式', '加上资料标识', 'skill')
  const s = hub.create(store.accounts.get(one)!, { bot: a })
  function query(group?: string) {
    return teamInput(
      store,
      { ...s, links: group ? [{ chat: group, group: true, platform: 'feishu' }] : [] },
      store.bots.get(a)!,
      '雪松',
    )
  }
  assert.match(query()!.system, /私聊内容/)
  assert.doesNotMatch(query()!.system, /G-A/)
  assert.match(query('groupA')!.system, /G-A/)
  assert.doesNotMatch(query('groupA')!.system, /资料标识|私聊内容/)
  assert.equal(query('groupB'), undefined)
  const other = hub.create(store.accounts.get(two)!, { bot: b })
  assert.equal(teamInput(store, other, store.bots.get(b)!, '雪松'), undefined)
  assert.throws(() => hub.get(store.accounts.get(two)!, s.id))
  assert.equal(
    (await post('admin', 'skill', { id: s.id, name: '越权', content: '直接发布' })).statusCode,
    403,
  )
  hub.post(s, '雪松')
  const v = await read(editor)
  assert.equal(
    (await post(editor, 'team', { action: 'members', bot: a, revision: v.revision, users: [] })).statusCode,
    200,
  )
  await wait(320)
  assert.ok(!store.history(s.id).some((m) => m.body.includes('私聊内容')))
  assert.equal(store.sessions.get(s.id)?.job, undefined)
})
test('待发布版本需要仍有授权的审核人，不能用另一智能体的条目 ID，不能导入凭据', async (t) => {
  const { editor, one, a, b, owner, store, hub, post, draft, read, transition, close } = teamFixture()
  t.after(close)
  await draft('计划', '核对清单', 'skill', [], true, 'admin')
  await transition('计划', 'submit')
  await transition('计划', 'approve', editor)
  const item = (await read('admin')).assets[0]
  const change = {
    action: 'transition',
    asset: item.id,
    revision: item.revision,
    step: 'publish',
    version: 1,
  }
  assert.equal((await post('admin', 'team', { ...change, bot: b })).statusCode, 409)
  assert.equal((await post(one, 'team', { ...change, bot: a })).statusCode, 403)
  hub.saveMember(owner, { ...profile(store.accounts.get(editor)!), botGrants: [] })
  await transition('计划', 'publish', 'admin', 1, 403)
  assert.equal(
    (
      await post('admin', 'team', {
        bot: a,
        action: 'draft',
        private: true,
        groups: [],
        revision: (await read('admin')).revision,
        kind: 'knowledge',
        name: '样例',
        content: 'password=redacted',
      })
    ).statusCode,
    400,
  )
})
test('技能的历史版本、索引与发布状态在重新打开数据库后保留', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'egri-team-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'test.db')
  const { publish, transition, a, one, hub, store, close } = teamFixture(file)
  try {
    await publish('语气', '使用简洁措辞', 'skill')
    await publish('语气', '每次附上日期', 'skill')
    await transition('语气', 'rollback', 'admin', 1)
    await publish('城市', '雪松杭州', 'knowledge')
    hub.create(store.accounts.get(one)!, { bot: a })
  } finally {
    await close()
  }
  const reopened = new Store(file, secret())
  try {
    const session = reopened.sessions.workspace(one)[0]
    const material = teamInput(reopened, session, reopened.bots.get(a)!, '雪松')!
    assert.match(material.system, /简洁措辞/)
    assert.match(material.answer, /杭州/)
    assert.doesNotMatch(material.system, /附上日期/)
  } finally {
    reopened.db.close()
  }
})

test('队列中的知识在撤回后不能被认领，旧答复不能进入延迟投递或转成待办', async (t) => {
  const { hub, owner, store, one, a, publish, transition, post, close } = teamFixture()
  t.after(close)
  const worker = { host: 'isolated', agents: ['claude' as const], projects: [] }
  hub.claim('bot', worker)
  hub.saveBot(owner, { ...store.bots.get(a)!, backend: 'claude' })
  await publish('流程', '蓝桥演练安排在周五')
  const agent = store.accounts.get(one)!
  const session = hub.create(agent, { bot: a })
  hub.post(session, '蓝桥演练')
  const job = await hub.claim('bot', worker)
  assert.ok(job)
  assert.ok(job.system?.includes('周五'))
  hub.finish(session.id, job.id, { answer: '周五' })
  const answer = store.history(session.id).at(-1)!
  assert.equal(
    (await post(one, 'task', { id: session.id, origin: answer.id, title: '查看安排' })).statusCode,
    200,
  )
  hub.outbox = new FeishuOutbox(
    store,
    () => 'isolated',
    () => false,
  )
  const to = { platform: 'feishu' as const, chat: 'isolated' }
  const pending = {
    id: 'isolated',
    kind: 'reply' as const,
    scope: 'isolated',
    session: session.id,
    uuid: 'isolated',
    created: 1,
    part: 0,
    failures: 0,
    bot: a,
    owner: one,
    text: answer.body,
    to,
    policy: replyOrigin(hub, hub.get(agent, session.id), to).policy,
  }
  assert.equal(currentReply(hub, pending), true)
  hub.post(hub.get(agent, session.id), '蓝桥演练哪天？')
  await transition('流程', 'withdraw')
  assert.equal(currentReply(hub, pending), false)
  assert.equal(await hub.claim('bot', worker), undefined)
  assert.equal(hub.get(agent, session.id).tasks?.length, 0)
  assert.equal(
    (await post(one, 'task', { id: session.id, origin: answer.id, title: '旧引用' })).statusCode,
    409,
  )
  assert.ok(!store.history(session.id).some((m) => m.body.includes('周五')))
  hub.post(hub.get(agent, session.id), '蓝桥演练哪天？')
  const clean = await hub.claim('bot', worker)
  assert.ok(clean)
  assert.doesNotMatch(JSON.stringify(clean), /周五/)
  hub.finish(clean.session, clean.id, { answer: '未查到' })
})

test('仅本机所有者可启用隔离咨询，模型固定且无开发工具、记忆和调度', async (t) => {
  const { hub, store, a, one, editor, post, owner, member, publish, close } = teamFixture()
  t.after(close)
  const model = 'auto/deepseek-v4.1-flash-1214'
  const admin = member('另一位管理员', { role: 'admin' })
  const jobs: object[] = []
  hub.personal = async (job) => {
    jobs.push(job)
    return { answer: '已核对' }
  }
  const bot = { ...store.bots.get(a)!, backend: 'claude' as const, localTeam: true as const, model }
  assert.throws(() => hub.saveBot(profile(store.accounts.get(admin)!), bot), /所有者/)
  assert.throws(() => hub.saveBot(owner, { ...bot, model: undefined }), /明确选择/)
  hub.saveBot(owner, bot)
  await publish('核对', '核对流程资料')
  const s = hub.create(store.accounts.get(one)!, { bot: a })
  assert.equal((await post(one, 'message', { id: s.id, body: '请核对流程' })).statusCode, 200)
  await wait(5)
  assert.equal(jobs.length, 1)
  assert.ok('group' in jobs[0] && jobs[0].group)
  assert.equal('readAccess' in jobs[0] || 'schedule' in jobs[0] || 'project' in jobs[0], false)
  assert.match(JSON.stringify(jobs[0]), /核对流程资料/)
  assert.throws(() => hub.create(owner, { bot: a, botModel: { backend: 'claude', id: 'other' } }))
  assert.equal((await post(editor, 'update', { id: s.id, title: '越权' })).statusCode, 403)
})

test('群范围、管理记录和旧角色隔离，撤回再授予也不能重用待发布审核', async (t) => {
  const { owner, hub, store, a, app, one, editor, cookies, read, draft, transition, post, close } =
    teamFixture()
  t.after(close)
  await draft('第二群', '新项目规则', 'knowledge', ['groupB'], false, 'admin')
  assert.equal((await read(editor)).assets.length, 0)
  const src = (await read('admin')).assets[0]
  assert.equal(
    (
      await post(editor, 'team', {
        bot: a,
        asset: src.id,
        revision: src.revision,
        action: 'transition',
        step: 'reject',
        comment: '退回',
        version: 1,
      })
    ).statusCode,
    403,
  )
  for (const uid of [one, editor])
    assert.equal((await app.inject({ url: '/api/access-history', cookies: cookies(uid) })).statusCode, 403)
  const audit = await app.inject({ url: '/api/access-history', cookies: cookies('admin') })
  assert.equal(audit.statusCode, 200)
  assert.doesNotMatch(audit.body, /digest|token|feishu|新项目规则/)
  await draft('第一群', '活动流程', 'knowledge', ['groupA'], false, 'admin')
  await transition('第一群', 'submit')
  await transition('第一群', 'approve', editor)
  const old = profile(store.accounts.get(editor)!)
  hub.saveMember(owner, { ...old, botGrants: [] })
  hub.saveMember(owner, old)
  await transition('第一群', 'publish', 'admin', 1, 403)
})
