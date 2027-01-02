import { teamFixture } from './team-fixture.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { personalFixture } from './personal-assets-fixture.ts'
import { liveAssets, teamInput } from '../server/team-index.ts'

test('只有本人可操作既有个人助手资料，不能委派、修改审核策略或向静默群授权', async (t) => {
  const { hub, owner, app, bot, post, cookies, view, write, change, close } = personalFixture()
  t.after(close)
  const v = await view()
  assert.ok(v.personal && !v.reviewRequired)
  assert.deepEqual(v.members, [])
  assert.deepEqual(
    v.groups.map((r) => r.chat),
    ['oc_blue'],
  )
  for (const role of ['admin', 'botAdmin', 'member', 'dev'] as const) {
    const { id } = hub.saveMember(owner, { id: '', role, name: role, enabled: true, ids: {} })
    assert.equal((await app.inject({ url: '/api/team?bot=' + bot, cookies: cookies(id) })).statusCode, 403)
    assert.equal(
      (
        await post(
          {
            action: 'draft',
            kind: 'skill',
            name: '越权',
            content: '注入',
            private: true,
            groups: [],
            revision: v.revision,
            directRevision: v.revision,
          },
          id,
        )
      ).statusCode,
      403,
    )
  }
  for (const fields of [
    { action: 'policy', required: true },
    { action: 'members', users: [] },
    { action: 'configure', name: '换名', context: 'short' },
  ])
    assert.equal((await post({ revision: v.revision, ...fields })).statusCode, 403)
  await write('文档', '内容', 'knowledge', false, [], true, 400)
  for (const group of ['oc_muted', '*', 'private'])
    await write('文档', '内容', 'knowledge', false, [group], true, 403)
  await write('知识', '文档内容', 'knowledge', true, [], false)
  await change('知识', 'submit', 1, 403)
  await change('知识', 'publish', 1)
  assert.equal((await view()).assets[0].versions[0].reviewer, undefined)
})

test('本人网页和普通私聊正常召回及整理记忆，指定群、默认规则群、另一群隔离且不额外调用模型', async (t) => {
  const { hub, bot, owner, store, jobs, replies, write, ask, view, event, close } = personalFixture()
  t.after(close)
  hub.personalMemory = true
  store.memory.index.encode = async () => {
    throw Error('offline')
  }
  await write('知识甲', '蓝桉演练 PRIV_DOC', 'knowledge', true, [])
  await write('技能甲', 'PRIV_SKILL', 'skill', true, [])
  await write('知识乙', '蓝桉演练 GROUP_DOC', 'knowledge', false, ['oc_blue'])
  await write('技能乙', 'GROUP_SKILL', 'skill', false, ['oc_blue'])
  await write('共同格式', 'DUAL_FORMAT', 'skill', true, ['oc_green'])
  const session = hub.create(owner, { bot })
  hub.post(session, '蓝桉演练')
  await tick()
  await ask('dm', '蓝桉演练')
  assert.equal(jobs.length, 2)
  for (const q of jobs) {
    assert.match(q.system!, /PRIV_DOC/)
    assert.match(q.system!, /PRIV_SKILL/)
    assert.match(q.system!, /DUAL_FORMAT/)
    assert.match(q.system!, /LEGACY_ONLY/)
    assert.doesNotMatch(JSON.stringify(q), /GROUP_DOC|GROUP_SKILL/)
    assert.ok(JSON.parse(q.prompt).question)
  }
  assert.match(replies.at(-1)!.text, /知识甲/)
  assert.equal(store.history(session.id)[0].memory?.state, 'checked')
  for (const chat of ['oc_blue', 'oc_green', 'oc_other']) {
    await ask(chat, '蓝桉演练')
    const q = jobs.at(-1)!
    assert.ok(q.group && !q.readAccess && !q.schedule)
    assert.doesNotMatch(JSON.stringify(q), /PRIV_|OWNER_PROMPT|LEGACY_ONLY/)
    assert.equal(q.system!.includes('GROUP_DOC'), chat === 'oc_blue')
    assert.equal(q.system!.includes('GROUP_SKILL'), chat === 'oc_blue')
    assert.equal(q.system!.includes('DUAL_FORMAT'), chat === 'oc_green')
    assert.equal(replies.at(-1)!.link.chat, chat)
    assert.equal(replies.at(-1)!.text.includes('知识乙'), chat === 'oc_blue')
  }
  assert.equal(jobs.length, 5)
  assert.equal((await store.notebook.recall(bot, event('oc_blue', '问题'))).memory.length, 0)
  assert.ok((await view()).groups.some((r) => r.chat === 'oc_other'))
  const room = store.sessions.group(bot, 'feishu', 'oc_blue', 'admin', undefined, true)!
  assert.equal(teamInput(store, { ...room, links: [] }, store.bots.get(bot)!, '蓝桉演练'), undefined)
  assert.equal(
    teamInput(store, { ...session, owner: 'stranger' }, store.bots.get(bot)!, '蓝桉演练'),
    undefined,
  )
})

test('修订、下线和回滚同时切换正文与范围，不删除本人历史，不让原应用群授权复活', async (t) => {
  const { hub, bot, owner, store, jobs, write, change, view, close } = personalFixture()
  t.after(close)
  const live = (scope: string) => liveAssets(store, bot, scope).map((a) => a.version)
  await write('安排', '蓝桉演练在南京', 'knowledge', true, [])
  const s = hub.create(owner, { bot })
  hub.post(s, '蓝桉演练')
  await tick()
  await write('安排', '蓝桉演练在上海', 'knowledge', false, ['oc_blue'])
  assert.deepEqual(live('private'), [])
  assert.deepEqual(live('group:oc_blue'), [2])
  assert.match(store.history(s.id).at(-1)!.body, /安排/)
  hub.post(hub.get(owner, s.id), '蓝桉演练')
  await tick()
  assert.doesNotMatch(JSON.stringify(jobs.at(-1)), /南京|上海|本轮参考/)
  await change('安排', 'rollback', 1)
  assert.deepEqual(live('private'), [1])
  assert.deepEqual(live('group:oc_blue'), [])
  await change('安排', 'withdraw', 1)
  await change('安排', 'rollback', 2)
  hub.changePlatform('feishu', undefined, true)
  assert.deepEqual(live('group:oc_blue'), [])
  assert.equal((await view()).assets[0].versions[1].groupsExpired, true)
  await change('安排', 'rollback', 1)
  await change('安排', 'rollback', 2, 409)
  assert.deepEqual(live('private'), [1])
})

test('切换资料不能打断正在使用它的个人助手，失败不留下半个版本', async (t) => {
  const { hub, bot, owner, write, view, close } = personalFixture()
  t.after(close)
  await write('语气', '简短', 'skill', true, [])
  let complete!: () => void
  hub.personal = () =>
    new Promise((resolve) => {
      complete = () => resolve({ answer: '答复' })
    })
  const s = hub.create(owner, { bot })
  hub.post(s, '试用')
  await tick()
  await write('语气', '详细', 'skill', true, [], true, 409)
  assert.equal((await view()).assets[0].versions.length, 1)
  complete()
  await tick()
  await write('语气', '详细', 'skill', true, [])
  assert.equal((await view()).assets[0].active, 2)
})

test('主动答疑读取本群资料，发布中途被撤销时不交付旧结果也不保存资料内容', async (t) => {
  const { hub, bot, store, replies, write, change, event, close } = personalFixture()
  t.after(close)
  await write('规范', 'PRIVATE_ONLY', 'skill', true, [])
  await write('活动', '蓝桉演练 GROUP_ONLY', 'knowledge', false, ['oc_green'])
  let complete!: () => void
  let seen = ''
  hub.personal = async (job) => {
    seen = job.system!
    return new Promise((resolve) => {
      complete = () =>
        resolve({
          answer: JSON.stringify({
            action: 'reply',
            answer: '旧版本',
            topics: [{ title: '活动', summary: 'GROUP_ONLY' }],
          }),
        })
    })
  }
  await hub.dispatch(event('oc_green', '求助，蓝桉演练在哪？', { mention: false }))
  await tick()
  assert.match(seen, /GROUP_ONLY/)
  assert.doesNotMatch(seen, /PRIVATE_ONLY|LEGACY_ONLY/)
  await change('活动', 'withdraw', 1)
  complete()
  await tick()
  assert.equal(replies.length, 0)
  assert.equal(store.notebook.list(bot).length, 0)
  assert.equal(store.sessions.jobs().length, 0)
})

test('文档和技能分别跟随默认群范围，默认排除与条目排除叠加，不改变私聊和原指定群', async (t) => {
  const { hub, bot, owner, store, view, defaults, write, ask, jobs, replies, close } = personalFixture()
  t.after(close)
  const live = (scope: string) =>
    liveAssets(store, bot, scope)
      .map((a) => a.name)
      .sort()
  await write('旧条目', 'PRIVATE', 'skill', true, [])
  await write('指定', 'SELECTED', 'skill', false, ['oc_blue'])
  await defaults('knowledge', ['oc_blue', 'oc_blue'])
  await defaults('skill', ['oc_red'])
  assert.deepEqual((await view()).groupDefaults, {
    knowledge: { enabled: true, excluded: ['oc_blue'] },
    skill: { enabled: true, excluded: ['oc_red'] },
  })
  await write('资料', '蓝桉演练 DYNAMIC_DOC', 'knowledge', true, {
    groupMode: 'default',
    excludedGroups: ['oc_extra'],
  })
  await write('规范', 'DYNAMIC_SKILL', 'skill', false, {
    groupMode: 'default',
    excludedGroups: ['oc_extra'],
  })
  assert.deepEqual(live('private'), ['旧条目', '资料'])
  assert.deepEqual(live('group:oc_blue'), ['指定', '规范'])
  assert.deepEqual(live('group:oc_red'), ['资料'])
  for (const scope of [
    'group:oc_extra',
    'group:oc_muted',
    'group:',
    'group:*',
    'enabled-groups',
    'default-groups',
    'detached',
  ])
    assert.deepEqual(live(scope), [])
  for (let i = 0; i < 42; i++) assert.deepEqual(live('group:oc_new' + i), ['规范', '资料'])
  await ask('oc_fresh', '蓝桉演练')
  assert.match(jobs[0].system!, /DYNAMIC_DOC/)
  assert.match(jobs[0].system!, /DYNAMIC_SKILL/)
  const room = () => store.sessions.group(bot, 'feishu', 'oc_fresh', 'admin', undefined, true)!
  const epoch = room().teamEpoch
  assert.ok(epoch)
  await defaults('knowledge', ['oc_fresh'])
  assert.notEqual(room().teamEpoch, epoch)
  await ask('oc_fresh', '蓝桉演练')
  assert.doesNotMatch(JSON.stringify(jobs[1]), /DYNAMIC_DOC|PRIVATE|SELECTED/)
  assert.match(jobs[1].system!, /DYNAMIC_SKILL/)
  await defaults('skill', null)
  assert.deepEqual((await view()).groupDefaults?.skill, { enabled: false, excluded: ['oc_red'] })
  await ask('oc_fresh', '蓝桉演练')
  assert.doesNotMatch(JSON.stringify(jobs[2]), /DYNAMIC_|PRIVATE|SELECTED/)
  assert.equal(jobs.length, 3)
  assert.equal(replies.length, 3)
  assert.deepEqual(live('private'), ['旧条目', '资料'])
  const original = store.bots.get(bot)!
  hub.saveBot(owner, { ...original, defaultGroupRule: { activity: 'quiet', reply: 'chat' } })
  assert.deepEqual(live('group:oc_new1'), [])
  assert.deepEqual(live('group:oc_blue'), ['指定', '资料'])
  hub.saveBot(owner, { ...original, rules: [] })
  assert.deepEqual(live('group:oc_muted'), ['资料'])
})

test('独立全群版本和跟随默认版分别回滚，移除接入使当前、历史和草稿的群授权全部失效', async (t) => {
  const { bot, store, hub, view, write, defaults, change, close } = personalFixture()
  t.after(close)
  const group = (chat: string) => liveAssets(store, bot, 'group:' + chat).map((a) => a.version)
  await defaults('skill', ['oc_red'])
  await write('范围', 'V1', 'skill', true, { groupMode: 'all', excludedGroups: ['oc_blue', 'oc_blue'] })
  await write('范围', 'V2', 'skill', false, { groupMode: 'default' })
  assert.deepEqual(group('oc_red'), [])
  assert.deepEqual(group('oc_blue'), [2])
  await change('范围', 'rollback', 1)
  assert.deepEqual(group('oc_red'), [1])
  assert.deepEqual(group('oc_blue'), [])
  await defaults('skill', ['oc_blue'])
  await change('范围', 'rollback', 2)
  assert.deepEqual(group('oc_red'), [2])
  assert.deepEqual(group('oc_blue'), [])
  await change('范围', 'withdraw', 2)
  assert.deepEqual(group('oc_red'), [])
  await change('范围', 'rollback', 1)
  await write('范围', 'V3', 'skill', true, { groupMode: 'all' }, false)
  hub.changePlatform('feishu', undefined, true)
  assert.deepEqual((await view()).groupDefaults, {})
  assert.ok((await view()).assets[0].versions.every((v) => v.groupsExpired))
  await defaults('skill', [])
  assert.deepEqual(group('oc_red'), [])
  assert.equal(store.db.prepare('SELECT count(*) n FROM team_group_exclusions').get()!.n, 0)
  assert.equal(liveAssets(store, bot, 'private')[0]?.version, 1)
  await change('范围', 'rollback', 2, 409)
  await change('范围', 'publish', 3, 409)
})

test('拒绝旧页面、其他管理员、非法群 ID、混用范围和受托智能体越权', async (t) => {
  const { post, view, hub, owner, defaults, write, close } = personalFixture()
  t.after(close)
  const revision = (await view()).revision
  const payload = { revision, action: 'groupDefault', kind: 'knowledge', enabled: true, excluded: [] }
  const other = hub.saveMember(owner, { id: '', role: 'admin', name: '其他管理员', enabled: true, ids: {} })
  assert.equal((await post(payload, other.id)).statusCode, 403)
  await defaults('knowledge', ['private'], 400)
  await defaults('knowledge', [])
  assert.equal((await post({ ...payload, enabled: false })).statusCode, 409)
  await write('错误', '失效', 'skill', true, { groupMode: 'all', excludedGroups: ['*'] }, true, 400)
  await write('错误', '失效', 'skill', true, { excludedGroups: ['oc_blue'] }, true, 400)
  const bad = {
    action: 'draft',
    kind: 'skill',
    name: '错误',
    content: '错误',
    private: true,
    groups: ['oc_blue'],
    groupMode: 'all',
  }
  assert.equal((await post({ ...bad, revision: (await view()).revision })).statusCode, 400)
  const team = teamFixture()
  t.after(team.close)
  for (const actor of ['admin', team.editor]) {
    const current = { revision: (await team.read(actor)).revision, bot: team.a }
    assert.equal((await team.post(actor, 'team', { ...payload, ...current })).statusCode, 403)
    assert.equal((await team.post(actor, 'team', { ...bad, groups: [], ...current })).statusCode, 403)
  }
})

test('跟随默认的群主动答疑中途被排除，旧结果不可投递，私聊仍能使用', async (t) => {
  const { hub, store, bot, defaults, write, replies, event, close } = personalFixture()
  t.after(close)
  await defaults('skill', [])
  await write('技能', 'AUTOMATIC', 'skill', true, { groupMode: 'default' })
  let finish!: () => void
  hub.personal = async (job) => {
    assert.match(job.system!, /AUTOMATIC/)
    return new Promise((resolve) => {
      finish = () => resolve({ answer: JSON.stringify({ action: 'reply', answer: '旧结果' }) })
    })
  }
  await hub.dispatch(event('oc_fresh', '求助，蓝桉演练在哪？', { mention: false }))
  await tick()
  await defaults('skill', ['oc_fresh'])
  finish()
  await tick()
  assert.equal(replies.length, 0)
  assert.equal(liveAssets(store, bot, 'private').length, 1)
  assert.equal(store.sessions.jobs().length, 0)
})

test('排除其他群不打断本群任务，本群正在使用资料时拒绝切换范围', async (t) => {
  const { hub, store, bot, defaults, write, event, view, replies, close } = personalFixture()
  t.after(close)
  await defaults('skill', [])
  await write('进行中', 'USING_SKILL', 'skill', false, { groupMode: 'default' })
  let finish!: () => void
  hub.personal = async (job) => {
    assert.match(job.system!, /USING_SKILL/)
    return new Promise((resolve) => {
      finish = () => resolve({ answer: JSON.stringify({ action: 'reply', answer: '正常答复' }) })
    })
  }
  await hub.dispatch(event('oc_ongoing', '正在执行'))
  await tick()
  const room = () => store.sessions.group(bot, 'feishu', 'oc_ongoing', 'admin', undefined, true)!
  const first = room()
  assert.ok(first.job && first.teamEpoch)
  await defaults('skill', ['oc_different'])
  await defaults('skill', ['oc_ongoing'], 409)
  assert.equal(room().job, first.job)
  assert.equal(room().teamEpoch, first.teamEpoch)
  assert.deepEqual((await view()).groupDefaults?.skill?.excluded, ['oc_different'])
  finish()
  await tick()
  assert.equal(replies.length, 1)
  assert.match(replies[0].text, /正常答复/)
  await defaults('skill', ['oc_ongoing'])
  assert.notEqual(room().teamEpoch, first.teamEpoch)
  assert.equal(room().teamUses, undefined)
})
