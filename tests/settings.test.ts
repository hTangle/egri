import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync } from 'node:fs'
import { Store, key, secret } from '../server/store.ts'
import { Hub } from '../server/hub.ts'
import { command, bundledCodexModels } from '../server/runner.ts'
import { appFor } from '../server/app.ts'
import { defaults, fallback } from '../shared.ts'
import type { Agent, Job } from '../shared.ts'

const dev = {
  host: 'worker',
  agents: ['codex', 'claude'] as Agent[],
  projects: [{ name: 'site', branch: 'main' }],
  models: fallback,
}
const input = { agent: 'codex' as const, project: 'site' }
const first = {
  model: 'gpt-5.4',
  effort: 'medium' as const,
  mode: 'review' as const,
  instructions: '中文回复',
}
function fixture(file = ':memory:') {
  const token = secret()
  const store = new Store(file, token)
  const hub = new Hub(store)
  const user = store.accounts.get('admin')!
  hub.saveMember(user, {
    id: user.id,
    name: '管理员',
    ids: { feishu: 'admin' },
    role: 'admin',
    enabled: true,
  })
  hub.claim('dev', dev)
  const dm = (text: string) =>
    hub.receive({
      platform: 'feishu',
      chat: 'dm',
      id: key(),
      sender: 'admin',
      text,
      group: false,
      mention: true,
    })
  return { hub, store, user, token, dm }
}

test('在同一会话调整配置，已提交任务用原参数，网页与私聊共用新参数', async () => {
  const { hub, user, store, dm } = fixture()
  const deliveries: string[] = []
  hub.send = async (_link, text) => {
    deliveries.push(text)
  }
  const s = hub.create(user, { ...input, settings: first })
  const other = hub.create(user, input)
  const read = () => hub.get(user, s.id)
  dm('!use ' + s.id)
  dm('第一次请求')
  assert.match(dm('!models')!, /gpt-5\.5/)
  dm('!model gpt-5.5 high')
  assert.deepEqual(hub.view(user, s.id).sessions.find((x) => x.id === s.id)?.activeRun, {
    model: first.model,
    mode: 'review',
    effort: 'medium',
  })
  const job = hub.claim('dev', dev)!
  assert.deepEqual(job.settings, first)
  assert(command(job, false).includes('read-only'))
  dm('!mode edit')
  hub.update(read(), { settings: { effort: 'xhigh' } })
  assert.match(dm('!settings')!, /xhigh/)
  hub.finish(s.id, job.id, { answer: '完成', resume: 'original-thread' })
  assert.deepEqual(store.history(s.id)[1].run, { model: first.model, mode: 'review', effort: 'medium' })
  assert.equal(read().settings?.effort, 'xhigh')
  hub.post(read(), '第二次请求')
  const next = hub.claim('dev', dev)!
  assert.equal(next.resume, 'original-thread')
  assert.deepEqual(next.settings, {
    model: 'gpt-5.5',
    effort: 'xhigh',
    mode: 'edit',
    instructions: '中文回复',
  })
  assert.equal(next.prompt, '第二次请求')
  assert.deepEqual(hub.get(user, other.id).settings, defaults)
  hub.finish(s.id, next.id, { answer: '好的' })
  assert.equal(store.history(s.id).length, 4)
  assert.equal(hub.view(user, s.id).sessions.find((x) => x.id === s.id)?.activeRun, undefined)
  dm('!settings reset')
  assert.deepEqual(read().settings, defaults)
  assert.equal(read().resume, 'original-thread')
  await Promise.all(hub.deliveries.values())
  assert.deepEqual(deliveries, ['完成', '[管理员] 第二次请求', '好的'])
  store.db.close()
})

test('会话配置经 SQLite 重启保留，兼容没有设置的旧会话', () => {
  const db = join(mkdtempSync(join(tmpdir(), 'egri-config-')), 'app.sqlite')
  const { hub, store, token, user } = fixture(db)
  const a = hub.create(user, { ...input, settings: first })
  const b = hub.create(user, input)
  delete b.settings
  store.sessions.put(b)
  store.db.close()
  const second = new Hub(new Store(db, token))
  second.claim('dev', dev)
  assert.deepEqual(second.get(user, a.id).settings, first)
  second.post(second.get(user, b.id), 'legacy')
  const job = second.claim('dev', dev)!
  assert.deepEqual(job.settings, defaults)
  assert.deepEqual(command(job, false), [
    'codex',
    'exec',
    '--sandbox',
    'workspace-write',
    '--json',
    '--skip-git-repo-check',
    '-',
  ])
  second.store.db.close()
})

test('网页创建和更新设置时校验访问权限、字段、模型 ID 及强度，拒绝将开发设置带入机器人', async (t) => {
  const { hub, store, user } = fixture()
  const app = appFor(hub)
  t.after(async () => {
    await app.close()
    store.db.close()
  })
  const cookies = { egri: store.ticket(user.id) }
  const create = await app.inject({
    url: '/api/create',
    method: 'POST',
    payload: { ...input, settings: first },
    cookies,
  })
  assert.equal(create.statusCode, 200)
  const id = create.json().id
  const update = (settings: object, session = id, auth = cookies) =>
    app.inject({ url: '/api/update', method: 'POST', payload: { id: session, settings }, cookies: auth })
  assert.deepEqual(hub.get(user, id).settings, first)
  const other = hub.saveMember(user, { id: '', name: 'dev', role: 'dev', ids: {}, enabled: true })
  assert.equal((await update({ model: 'gpt-5.5' }, id, { egri: store.ticket(other.id) })).statusCode, 403)
  for (const bad of [
    { effort: 'invalid' },
    { effort: 'ultra' },
    { mode: 'all' },
    { model: '--option' },
    { model: 'bad model' },
    { instructions: 'a'.repeat(4001) },
    { extra: 'no' },
  ])
    assert.equal((await update(bad)).statusCode, 400)
  assert.deepEqual(hub.get(user, id).settings, first)
  assert.equal((await update({ effort: 'high' })).statusCode, 200)
  assert.deepEqual(hub.get(user, id).settings, { ...first, effort: 'high' })
  const bot = hub.saveBot(user, {
    id: '',
    name: 'FAQ',
    enabled: true,
    backend: 'faq',
    skills: [],
    prompt: '',
    rules: [],
    users: [],
  })
  const consult = hub.create(user, { bot: bot.id })
  assert.equal((await update(first, consult.id)).statusCode, 403)
  assert.throws(() => hub.create(user, { bot: bot.id, settings: first }), /权限/)
  hub.update(hub.get(user, id), { archived: true })
  assert.equal((await update(first)).statusCode, 409)
})

test('Claude 续聊沿用 session ID，切换模型时清除不支持的强度', () => {
  const { hub, store, dm } = fixture()
  dm('!dev claude site')
  dm('!model opus max')
  dm('!mode review')
  dm('hello')
  const job = hub.claim('dev', dev)!
  assert.deepEqual(command({ ...job, resume: 'original' }, false).slice(-8), [
    '--permission-mode',
    'plan',
    '--model',
    'opus',
    '--effort',
    'max',
    '--resume',
    'original',
  ])
  assert.throws(() => command({ ...job, project: undefined }, true), /无效/)
  assert.match(dm('!model haiku')!, /思考强度 default/)
  assert.throws(() => dm('!effort high'), /思考强度/)
  assert.throws(() => dm('!model --bad'), /格式/)
  assert.throws(() => dm('!mode unsupported'), /工作模式/)
  const minimal: Job = { id: 'job', session: 's', agent: 'claude', prompt: 'ok', settings: defaults }
  assert(!command(minimal, false).includes('--effort'))
  assert(!command(minimal, false).includes('--model'))
  store.db.close()
})

test('只暴露 CLI 的可见模型与已知强度，旧执行端无法静默忽略设置', () => {
  const list = bundledCodexModels(
    JSON.stringify({
      models: [
        { slug: 'hidden', visibility: 'hide' },
        {
          slug: 'example',
          visibility: 'list',
          instructions: 'private',
          supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'other' }],
        },
      ],
    }),
  )
  assert.deepEqual(list, [{ id: 'example', efforts: ['low', 'high'] }])
  const { hub, user, store } = fixture()
  const s = hub.create(user, { ...input, settings: first })
  hub.claim('dev', { ...dev, models: undefined })
  assert.throws(() => hub.post(s, 'message'), /升级/)
  assert.equal(store.history(s.id).length, 0)
  store.db.close()
})
