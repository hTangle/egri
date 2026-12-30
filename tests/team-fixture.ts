import assert from 'node:assert/strict'
import { Store, profile, secret } from '../server/store.ts'
import { Hub } from '../server/hub.ts'
import { appFor } from '../server/app.ts'
import { botRights, type Bot, type Member, type BotRight } from '../shared.ts'
import type { TeamView, AssetKind } from '../team.ts'

export function teamFixture(file = ':memory:') {
  const store = new Store(file, secret())
  const hub = new Hub(store)
  const owner = profile(store.accounts.get('admin')!)
  const member = (name: string, extra: Partial<Member> = {}) =>
    hub.saveMember(owner, { id: '', enabled: true, name, role: 'member', ids: {}, ...extra }).id
  const one = member('成员甲'),
    two = member('成员乙')
  const dev = member('开发者', {
    role: 'dev',
    projectGrants: [
      { project: 'alpha', run: true, write: false, models: ['auto/deepseek-v4.1-flash-1214'] },
    ],
  })
  function bot(name: string, extra: Partial<Bot> = {}) {
    return hub.saveBot(owner, {
      id: '',
      name,
      backend: 'faq',
      users: [one],
      enabled: true,
      skills: [],
      prompt: '',
      rules: [],
      ...extra,
    }).id
  }
  const a = bot('青松', {
    rules: ['groupA', 'groupB'].map((chat) => ({
      chat,
      activity: 'mention',
      reply: 'chat',
      platform: 'feishu',
    })),
  })
  const b = bot('白桦', { users: [two] })
  const editor = member('编辑', {
    role: 'botAdmin',
    botGrants: [
      { bot: a, rights: Object.keys(botRights) as BotRight[], members: [one], groups: ['groupA'] },
    ],
  })
  const app = appFor(hub)
  const cookies = (uid: string) => ({ egri: store.ticket(uid) })
  const post = (uid: string, path: string, payload: object) =>
    app.inject({ method: 'POST', url: '/api/' + path, cookies: cookies(uid), payload })
  const read = async (uid: string, bot = a) => {
    const res = await app.inject({ url: '/api/team?bot=' + bot, cookies: cookies(uid) })
    assert.equal(res.statusCode, 200, res.body.slice(0, 80))
    return res.json() as TeamView
  }
  async function policy(required: boolean, bot = a) {
    const revision = (await read('admin', bot)).revision
    const res = await post('admin', 'team', { action: 'policy', bot, revision, required })
    assert.equal(res.statusCode, 200, res.body)
  }
  async function directPublish(name: string, content: string, kind: AssetKind = 'knowledge') {
    await draft(name, content, kind, [], true, 'admin', a, true)
  }
  async function draft(
    name: string,
    content: string,
    kind: AssetKind = 'knowledge',
    groups: string[] = [],
    priv = true,
    uid = editor,
    bot = a,
    direct = false,
  ) {
    const view = await read(uid, bot)
    const item = view.assets.find((x) => x.name === name)
    const res = await post(uid, 'team', {
      action: 'draft',
      bot,
      kind,
      name,
      content,
      groups,
      private: priv,
      revision: item?.revision ?? view.revision,
      directRevision: direct ? view.revision : undefined,
      asset: item?.id,
    })
    assert.equal(res.statusCode, 200, res.body)
  }
  async function transition(
    name: string,
    step: string,
    uid = 'admin',
    version?: number,
    code = 200,
    bot = a,
  ) {
    const item = (await read(uid, bot)).assets.find((i) => i.name === name)!
    const res = await post(uid, 'team', {
      bot,
      revision: item.revision,
      action: 'transition',
      asset: item.id,
      step,
      version: version ?? item.versions.length,
      comment: '已核对范围',
    })
    assert.equal(res.statusCode, code, res.body)
  }
  async function publish(
    name: string,
    text: string,
    kind: AssetKind = 'knowledge',
    groups: string[] = [],
    priv = true,
  ) {
    await draft(name, text, kind, groups, priv)
    await transition(name, 'submit', editor)
    await transition(name, 'approve')
    await transition(name, 'publish')
  }
  async function close() {
    await app.close()
    store.db.close()
  }
  return {
    hub,
    store,
    one,
    two,
    dev,
    owner,
    a,
    b,
    editor,
    member,
    bot,
    app,
    cookies,
    post,
    read,
    policy,
    directPublish,
    draft,
    transition,
    publish,
    close,
  }
}
