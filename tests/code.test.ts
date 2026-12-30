import { test } from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { symlinkSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
import { Store, secret, profile, key } from '../server/store.ts'
import { appFor } from '../server/app.ts'
import { Hub } from '../server/hub.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { passages } from '../server/code/search.ts'
import { codeProject } from './code-project.ts'
import type { Job, CodeCatalog, Bot } from '../shared.ts'

function setup(t: TestContext) {
  const p = codeProject()
  const store = new Store(':memory:', secret())
  const owner = profile(store.accounts.get('admin')!)
  const hub = new Hub(store)
  const jobs: Job[] = []
  hub.personal = async (job) => {
    jobs.push(job)
    return { answer: '本轮回答 ' + jobs.length }
  }
  hub.saveMember(owner, { ...owner, ids: { feishu: 'owner' } })
  const bot: Bot = {
    id: '',
    name: '个人问答',
    backend: 'personal',
    enabled: true,
    users: [],
    prompt: '',
    skills: [],
    rules: [],
  }
  const { id } = hub.create(owner, { bot: hub.saveBot(owner, bot).id })
  const roots = [p.directory]
  const rt = new Runtime(store, { roots, files: { claude: 'test' } })
  const app = appFor(hub, { runtime: rt })
  t.after(async () => {
    await app.close()
    store.db.close()
    p.dispose()
  })
  const cookies = { egri_native: store.ticket('admin') }
  const post = (payload: object, url = '/api/code', c = cookies) =>
    app.inject({ url, method: 'POST', payload: { id, ...payload }, cookies: c })
  const catalog = { action: 'catalog', directory: p.directory }
  const assign = { ...catalog, action: 'assign', commit: p.sha, paths: [p.path], version: '' }
  const current = () => store.sessions.get(id)!
  const send = (body: string) => post({ body, codeVersion: current().codeVersion }, '/api/message')
  const history = () => store.history(id)
  const event = (text: string) =>
    hub.dispatch({
      id: key(),
      platform: 'feishu',
      sender: 'owner',
      group: false,
      mention: false,
      chat: 'private',
      text,
    })
  async function ask(body: string) {
    assert.equal((await send(body)).statusCode, 200)
    for (let i = 0; i < 300 && current().job; i++) await wait(10)
    assert.ok(!current().job)
    return history().at(-1)!
  }
  return {
    id,
    p,
    store,
    owner,
    hub,
    jobs,
    roots,
    bot,
    post,
    catalog,
    assign,
    current,
    ask,
    send,
    history,
    event,
  }
}

test('资料清单与授权校验项目、版本、路径、格式和大小，不允许绑定被共享的会话', async (t) => {
  const { p, store, hub, bot, owner, post, catalog, assign, current } = setup(t)
  const other = hub.saveMember(owner, {
    id: '',
    enabled: true,
    role: 'admin',
    name: '其他管理员',
    ids: {},
  }).id
  const guest = { egri_native: store.ticket(other) }
  assert.equal((await post(catalog, '/api/code', guest)).statusCode, 403)
  assert.equal((await post({ ...catalog, directory: join(p.directory, 'src') })).statusCode, 403)
  const team = hub.create(owner, { bot: hub.saveBot(owner, { ...bot, backend: 'faq' }).id })
  assert.equal((await post({ ...catalog, id: team.id })).statusCode, 403)
  const preview = { ...catalog, action: 'preview', commit: p.sha, path: p.path }
  assert.equal((await post(preview)).json().text, p.source(p.marker).trimEnd())
  assert.equal((await post(preview, '/api/code', guest)).statusCode, 403)
  assert.ok(!current().code)
  assert.equal((await post({ ...assign, paths: [p.path, p.path] })).statusCode, 400)
  p.put('secrets.ts', 'excluded by name')
  p.put('binary.ts', Buffer.from([0, 42]))
  p.put('config.ts', "const password = 'dummy-value'")
  p.put('large.md', 'x'.repeat(128 * 1024 + 1))
  symlinkSync('config.ts', join(p.directory, 'link.ts'))
  const commit = p.commit()
  const list = (await post(catalog)).json() as CodeCatalog
  assert.equal(list.commit, commit)
  assert.deepEqual(
    list.entries.map((f) => f.path),
    ['binary.ts', 'config.ts', 'other.ts', p.path],
  )
  assert.equal((await post(assign)).statusCode, 409)
  assert.equal((await post(preview)).statusCode, 409)
  for (const [path, status] of [
    ['link.ts', 403],
    ['.env', 403],
    ['../other.ts', 403],
    ['secrets.ts', 403],
    ['large.md', 403],
    ['binary.ts', 415],
    ['config.ts', 403],
  ] as const) {
    assert.equal((await post({ ...assign, commit, paths: [path] })).statusCode, status, path)
  }
  assert.ok(!current().codeVersion)
  hub.bind(current(), { platform: 'feishu', chat: 'private' })
  assert.equal((await post({ ...assign, commit })).statusCode, 403)
})

test('个人助手仅取指定提交，引用只按本轮记录回看，切换和撤销隔离历史及平台', async (t) => {
  const { id, p, jobs, post, assign, ask, current, history, event, roots } = setup(t)
  await ask('首轮私有问题')
  assert.equal((await post(assign)).statusCode, 200)
  const version = current().codeVersion!
  assert.ok(version)
  assert.equal((await post(assign)).statusCode, 409)
  assert.equal((await post({ body: '授权前的草稿' }, '/api/message')).statusCode, 409)
  const nextCommit = p.commit()
  const m = await ask('lookupInvoice 在哪里')
  assert.equal(m.role, 'assistant')
  assert.equal(m.codeVersion, version)
  assert.deepEqual(m.evidence, { commit: p.sha, ranges: [{ path: p.path, start: 1, end: 3 }] })
  assert.ok(jobs[1].prompt.includes(p.marker))
  assert.doesNotMatch(jobs[1].prompt, /首轮私有问题|WORKTREE|STAGED|UNSELECTED|本轮回答 1/)
  assert.ok(!JSON.stringify(history()).includes(p.marker))
  assert.equal(jobs[1].project, undefined)
  assert.ok(!jobs[1].system?.includes(p.marker))
  const request = { action: 'excerpt', message: m.id, index: 0 }
  assert.deepEqual((await post(request)).json(), { text: p.source(p.marker).trimEnd() })
  assert.equal((await post({ ...request, index: 1 })).statusCode, 409)
  assert.equal((await post({ ...request, path: 'other.ts' })).statusCode, 400)
  assert.ok(!String(await event('!list')).includes(id))
  await assert.rejects(event('!use ' + id), /工作台/)
  roots.pop()
  assert.equal((await post(request)).statusCode, 403)
  assert.equal((await ask('请读取')).role, 'error')
  assert.equal(jobs.length, 2)
  roots.push(p.directory)
  assert.equal(
    (await post({ ...assign, version, commit: nextCommit, paths: ['other.ts'] })).statusCode,
    200,
  )
  assert.equal((await post(request)).statusCode, 409)
  await ask('其他版本')
  assert.match(jobs[2].prompt, /UNSELECTED/)
  assert.doesNotMatch(jobs[2].prompt, /本轮回答|在哪里|请读取/)
  assert.equal((await post({ action: 'remove', version })).statusCode, 409)
  const newVersion = current().codeVersion
  assert.equal((await post({ action: 'remove', version: newVersion })).statusCode, 200)
  assert.equal((await post({ body: '过期', codeVersion: newVersion }, '/api/message')).statusCode, 409)
  await assert.rejects(event('!use ' + id), /工作台/)
  await ask('重新开始')
  assert.deepEqual(JSON.parse(jobs[3].prompt), [{ role: 'user', content: '重新开始' }])
  assert.ok(!current().code)
  assert.equal((await post(request)).statusCode, 409)
})

test('撤销时终止未完成的模型请求，丢弃迟到结果，恢复原文件会生成新授权', async (t) => {
  const { hub, assign, post, send, current, history } = setup(t)
  assert.equal((await post(assign)).statusCode, 200)
  const version = current().codeVersion
  let begin!: (signal: AbortSignal) => void
  let finish!: (result: { answer: string }) => void
  const started = new Promise<AbortSignal>((resolve) => {
    begin = resolve
  })
  const pending = new Promise<{ answer: string }>((resolve) => {
    finish = resolve
  })
  hub.personal = async (_, signal) => {
    begin(signal)
    return pending
  }
  try {
    assert.equal((await send('查询名称')).statusCode, 200)
    const signal = await Promise.race([started, wait(4000, undefined, { ref: false })])
    assert.ok(signal)
    assert.equal((await post({ ...assign, version })).statusCode, 409)
    assert.equal((await post({ action: 'remove', version })).statusCode, 200)
    assert.ok(signal.aborted)
  } finally {
    finish({ answer: '迟到的结果' })
  }
  assert.equal((await post({ ...assign, version: current().codeVersion })).statusCode, 200)
  assert.notEqual(current().codeVersion, version)
  assert.ok(!current().job)
  assert.ok(!history().some((m) => m.body.includes('迟到')))
})

test('从开发文件新建对话需确认，拒绝团队机器人与过期提交，成功后等待用户提问', async (t) => {
  const { hub, owner, bot, store, p, post, current, jobs } = setup(t)
  const team = hub.saveBot(owner, { ...bot, backend: 'faq' })
  const start = {
    id: undefined,
    bot: current().bot,
    action: 'start',
    paths: [p.path],
    directory: p.directory,
    commit: p.sha,
  }
  const before = store.sessions.all().length
  assert.equal(
    (await post({ id: undefined, action: 'catalog', directory: p.directory, bot: current().bot }))
      .statusCode,
    200,
  )
  assert.equal((await post({ ...start, bot: team.id })).statusCode, 403)
  const commit = p.commit()
  assert.equal((await post(start)).statusCode, 409)
  assert.equal(store.sessions.all().length, before)
  const response = await post({ ...start, commit })
  assert.equal(response.statusCode, 200)
  const s = store.sessions.get(response.json().id)!
  assert.ok(s.codeVersion)
  assert.deepEqual(s.code, { directory: p.directory, paths: [p.path], commit })
  assert.equal(s.bot, current().bot)
  assert.deepEqual(s.links, [])
  assert.deepEqual(store.history(s.id), [])
  assert.equal(jobs.length, 0)
})

test('助手按当前问题检索，任务清单里的其他文件不干扰选择', async (t) => {
  const { p, assign, post, ask, jobs } = setup(t)
  assert.equal((await post({ ...assign, paths: [p.path, 'other.ts'] })).statusCode, 200)
  assert.equal((await post({ title: '检查 other 的 UNSELECTED' }, '/api/task')).statusCode, 200)
  const m = await ask('请解释 src 目录中的实现')
  assert.deepEqual(
    m.evidence?.ranges.map((r) => r.path),
    [p.path],
  )
  assert.match(jobs[0].prompt, /检查 other/)
  assert.ok(jobs[0].prompt.includes(p.marker))
})

test('按标识符、中文和路径选段并保持行号，限制单轮检索范围', () => {
  const lines = Array.from({ length: 120 }, (_, i) =>
    i === 80 ? 'function parseInvoice() { /*发票状态*/ }' : '// placeholder',
  )
  const docs = [
    { path: 'app/core.ts', lines },
    { path: 'src/client.ts', lines: ['other'] },
  ]
  for (const query of ['parseInvoice', '这里的发票状态是什么']) {
    const hits = passages(docs, query)
    assert.equal(hits.length, 1)
    assert.deepEqual(hits[0], {
      path: 'app/core.ts',
      start: 65,
      end: 96,
      text: lines.slice(64, 96).join('\n'),
    })
  }
  assert.equal(passages(docs, 'client.ts')[0].path, 'src/client.ts')
  const hits = passages([{ path: 'app.ts', lines: Array(400).fill('a'.repeat(1900)) }], '概述')
  assert.ok(hits.length > 0 && hits.length <= 5 && hits.reduce((n, h) => n + h.text.length, 0) <= 8000)
})
