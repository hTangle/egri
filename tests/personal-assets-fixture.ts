import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import type { Source, Channel } from '../shared.ts'
import type { TeamView, AssetKind, AssetGroups } from '../team.ts'
import type { Assistant } from '../server/assistant.ts'
import { Store, key, profile, secret } from '../server/store.ts'
import { Hub } from '../server/hub.ts'
import { appFor } from '../server/app.ts'

// Local routing with a synthetic owner, no platform clients or saved configuration.
export function personalFixture() {
  const store = new Store(':memory:', secret())
  const hub = new Hub(store)
  const app = appFor(hub)
  const owner = profile(store.accounts.get('admin')!)
  hub.saveMember(owner, { ...owner, ids: { feishu: 'owner' } })
  const jobs: Parameters<Assistant>[0][] = []
  const replies: { link: Channel; text: string }[] = []
  hub.send = async (link, text) => {
    replies.push({ link, text })
  }
  hub.personal = async (job) => {
    jobs.push(job)
    if (job.group)
      return {
        answer: '群答复',
        assistantCalls: { egri_topics: { topics: [{ title: '测试', summary: '不应写入' }] } },
      }
    return {
      answer: '本人答复',
      assistantCalls: job.assistantTools?.includes('egri_memory')
        ? { egri_memory: { action: 'keep', used: [] } }
        : undefined,
    }
  }
  const bot = hub.saveBot(owner, {
    id: '',
    backend: 'personal',
    name: '我的助手',
    enabled: true,
    users: [],
    privateTools: false,
    model: 'auto/deepseek-v4.1-flash-1214[1m]',
    prompt: 'OWNER_PROMPT',
    skills: [{ name: '私人技能', content: 'LEGACY_ONLY' }],
    defaultGroupRule: { activity: 'mention', reply: 'chat', participation: 'low', memory: true },
    rules: [
      { platform: 'feishu', chat: 'oc_blue', activity: 'mention', reply: 'auto', memory: true },
      { platform: 'feishu', chat: 'oc_muted', activity: 'quiet', reply: 'chat' },
    ],
  }).id
  hub.platformBots.feishu = bot
  const cookies = (id = 'admin') => ({ egri: store.ticket(id) })
  async function view() {
    const res = await app.inject({ url: '/api/team?bot=' + bot, cookies: cookies() })
    assert.equal(res.statusCode, 200)
    return res.json() as TeamView
  }
  const post = (fields: object, actor = 'admin') =>
    app.inject({ url: '/api/team', method: 'POST', cookies: cookies(actor), payload: { bot, ...fields } })
  async function defaults(kind: AssetKind, excluded: string[] | null, code = 200) {
    const current = await view()
    const res = await post({
      action: 'groupDefault',
      kind,
      enabled: excluded !== null,
      excluded: excluded ?? current.groupDefaults?.[kind]?.excluded ?? [],
      revision: current.revision,
    })
    assert.equal(res.statusCode, code, res.body)
  }
  async function write(
    name: string,
    content: string,
    kind: AssetKind,
    priv: boolean,
    groups: string[] | Omit<AssetGroups, 'groups'>,
    direct = true,
    code = 200,
  ) {
    const v = await view()
    const asset = v.assets.find((i) => i.name === name)
    const res = await post({
      action: 'draft',
      name,
      kind,
      content,
      private: priv,
      ...(Array.isArray(groups) ? { groups } : { groups: [], ...groups }),
      asset: asset?.id,
      revision: asset?.revision ?? v.revision,
      directRevision: direct ? v.revision : undefined,
    })
    assert.equal(res.statusCode, code, res.body)
  }
  async function change(name: string, step: string, version: number, code = 200) {
    const v = await view()
    const asset = v.assets.find((i) => i.name === name)!
    const res = await post({
      action: 'transition',
      step,
      asset: asset.id,
      version,
      revision: asset.revision,
      directRevision: ['publish', 'rollback'].includes(step) ? v.revision : undefined,
    })
    assert.equal(res.statusCode, code, res.body)
  }
  const event = (chat: string, text: string, more: Partial<Source> = {}): Source => ({
    platform: 'feishu',
    chat,
    sender: chat === 'dm' ? 'owner' : 'stranger',
    group: chat !== 'dm',
    mention: chat !== 'dm',
    id: key(),
    text,
    ...more,
  })
  const ask = async (chat: string, text: string, more: Partial<Source> = {}) => {
    await hub.dispatch(event(chat, text, more))
    await tick()
  }
  return {
    hub,
    app,
    bot,
    owner,
    store,
    jobs,
    replies,
    cookies,
    view,
    post,
    defaults,
    write,
    change,
    event,
    ask,
    async close() {
      await hub.close()
      await app.close()
      store.db.close()
    },
  }
}
