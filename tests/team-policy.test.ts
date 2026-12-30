import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Hub } from '../server/hub.ts'
import { profile, secret, Store } from '../server/store.ts'
import { teamInput } from '../server/team-index.ts'
import { teamFixture } from './team-fixture.ts'

test('单账号新建智能体默认允许直发，添加成员和编辑基本配置不会重置策略', (t) => {
  const store = new Store(':memory:', secret())
  t.after(() => store.db.close())
  const hub = new Hub(store)
  const owner = profile(store.accounts.get('admin')!)
  const create = () =>
    hub.saveBot(owner, {
      id: '',
      name: '测试',
      prompt: '',
      enabled: true,
      backend: 'faq',
      users: [],
      rules: [],
      skills: [],
    }).id
  const single = create()
  const initial = store.bots.get(single)!
  assert.equal(initial.teamReview?.required, false)
  hub.saveMember(owner, { id: '', name: '成员', enabled: true, ids: {}, role: 'member' })
  hub.saveBot(owner, { ...initial, name: '改名', teamReview: undefined })
  assert.deepEqual(store.bots.get(single)?.teamReview, initial.teamReview)
  const shared = create()
  assert.equal(store.bots.get(shared)?.teamReview, undefined)
  hub.saveBot(owner, { ...store.bots.get(shared)!, teamReview: initial.teamReview })
  assert.equal(store.bots.get(shared)?.teamReview, undefined)
})

test('直发只开放给系统管理员，策略按智能体隔离，拒绝旧页面和受托角色越权', async (t) => {
  const { a, b, editor, read, policy, post, draft, close } = teamFixture()
  t.after(close)
  const set = async (uid: string, required: boolean, revision = '') =>
    post(uid, 'team', {
      bot: a,
      action: 'policy',
      revision: revision || (await read(uid)).revision,
      required,
    })
  const start = await read('admin')
  assert.equal(start.reviewRequired, true)
  assert.equal((await set(editor, false)).statusCode, 403)
  await policy(false)
  assert.equal((await set('admin', true, start.revision)).statusCode, 409)
  assert.equal((await read('admin', b)).reviewRequired, true)
  const off = await read('admin')
  assert.equal(off.reviewRequired, false)
  assert.equal(off.events[0].action, 'allowDirect')
  const content = {
    action: 'draft',
    bot: a,
    name: '规则',
    kind: 'skill',
    private: true,
    groups: [],
    content: '正文',
  }
  const delegated = (await read(editor)).revision
  assert.equal(
    (await post(editor, 'team', { ...content, revision: delegated, directRevision: delegated })).statusCode,
    403,
  )
  await draft('规则', '正文', 'skill', [], true, 'admin')
  const item = (await read('admin')).assets[0]
  const publish = {
    action: 'transition',
    bot: a,
    step: 'publish',
    asset: item.id,
    revision: item.revision,
    version: 1,
  }
  assert.equal((await post(editor, 'team', { ...publish, directRevision: delegated })).statusCode, 403)
  assert.equal((await post('admin', 'team', publish)).statusCode, 403)
  await policy(true)
  assert.equal((await post('admin', 'team', { ...publish, directRevision: off.revision })).statusCode, 409)
  assert.equal(
    (await post('admin', 'team', { ...publish, directRevision: (await read('admin')).revision }))
      .statusCode,
    403,
  )
  await policy(false)
  assert.equal((await post('admin', 'team', { ...publish, directRevision: off.revision })).statusCode, 409)
  assert.equal(
    (await post('admin', 'team', { ...publish, directRevision: (await read('admin')).revision }))
      .statusCode,
    200,
  )
  const live = (await read('admin')).assets[0]
  assert.equal(live.active, 1)
  assert.equal(live.versions[0].reviewer, undefined)
})

test('直发文档和技能同步生效，管理员回滚、恢复审核、补审旧版本', async (t) => {
  const { hub, store, a, one, editor, read, policy, directPublish, transition, post, close } = teamFixture()
  t.after(close)
  await policy(false)
  await directPublish('时间', '蓝桉演练周一')
  await directPublish('时间', '蓝桉演练周二')
  await directPublish('格式', '附上编号', 'skill')
  const session = hub.create(store.accounts.get(one)!, { bot: a })
  const lookup = () => teamInput(store, session, store.bots.get(a)!, '蓝桉演练')!
  assert.match(lookup().answer, /周二/)
  assert.match(lookup().system, /附上编号/)
  const view = await read('admin')
  const doc = view.assets.find((x) => x.kind === 'knowledge')!
  assert.deepEqual(doc.needsReview, [1, 2])
  assert.ok(doc.versions.every((v) => v.direct && !v.reviewer && v.publisher === 'admin'))
  await transition('时间', 'rollback', editor, 1, 403)
  const rollback = {
    bot: a,
    action: 'transition',
    step: 'rollback',
    asset: doc.id,
    version: 1,
    revision: doc.revision,
    directRevision: view.revision,
  }
  assert.equal((await post('admin', 'team', rollback)).statusCode, 200)
  assert.equal((await post('admin', 'team', rollback)).statusCode, 409)
  assert.equal((await read('admin')).events[0].action, 'directRollback')
  assert.match(lookup().answer, /周一/)
  assert.doesNotMatch(lookup().answer, /周二/)
  await policy(true)
  assert.match(lookup().answer, /周一/)
  await transition('时间', 'rollback', 'admin', 2, 403)
  await transition('时间', 'approve', 'admin', 2, 403)
  await transition('时间', 'approve', editor, 2)
  await transition('时间', 'rollback', 'admin', 2)
  assert.match(lookup().answer, /周二/)
})

test('直接发布只接受自己的草稿或已提交版本，禁止发布被退回的内容及越界群', async (t) => {
  const { a, editor, read, policy, draft, transition, post, close } = teamFixture()
  t.after(close)
  await policy(false)
  const direct = async () => {
    const view = await read('admin')
    const item = view.assets[0]
    return post('admin', 'team', {
      bot: a,
      asset: item.id,
      revision: item.revision,
      directRevision: view.revision,
      action: 'transition',
      step: 'publish',
      version: 1,
    })
  }
  await draft('规范', '旧版')
  assert.equal((await direct()).statusCode, 409)
  await transition('规范', 'submit', editor)
  await transition('规范', 'reject')
  assert.equal((await direct()).statusCode, 409)
  await draft('另一份', '新版')
  await transition('另一份', 'submit', editor)
  assert.equal((await direct()).statusCode, 200)
  const view = await read('admin')
  assert.equal(view.assets[0].versions[0].author, editor)
  assert.equal(view.events[0].action, 'directPublish')
  assert.equal(
    (
      await post('admin', 'team', {
        bot: a,
        revision: view.revision,
        directRevision: view.revision,
        action: 'draft',
        kind: 'skill',
        name: '错误',
        private: false,
        groups: ['groupOutside'],
        content: '正文',
      })
    ).statusCode,
    403,
  )
  assert.equal((await read('admin')).assets.length, 2)
})
