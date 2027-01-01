import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Store, secret } from '../server/store.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { Hub } from '../server/hub.ts'
import { appFor } from '../server/app.ts'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { setImmediate as tick } from 'node:timers/promises'

test('按智能体和全局分别计量，不把未知费用当零，拒绝额外调用', async () => {
  const store = new Store(':memory:', secret())
  try {
    const l = store.ledger
    const a = { job: 'one', scope: 'bot', session: 'test', agent: 'personal', source: '飞书私聊' }
    const limits = { paused: false, daily: 0, tokens: 0, usd: 1, burst: 0 }
    l.configure('bot', limits)
    let calls = 0
    await l.track(a, new AbortController().signal, async () => {
      calls++
      return { answer: 'private answer', usage: { input: 101, output: 8, cacheRead: 80 } }
    })
    await assert.rejects(
      l.track({ ...a, job: 'two' }, new AbortController().signal, async () => {
        calls++
        return {}
      }),
      /费用未知/,
    )
    assert.equal(calls, 1)
    const report = l.report('bot')
    assert.equal(report.today.n, 1)
    assert.equal(report.today.input, 101)
    assert.equal(report.month.cached, 80)
    assert.equal(report.month.priced, 0)
    assert.ok(!JSON.stringify(report).includes('private answer'))
    l.configure('*', { ...limits, usd: 0, daily: 2 })
    l.start({ ...a, scope: 'dev', job: 'three' })
    l.finish('three', 'done', { input: 70, output: 8, usd: 0.002 })
    assert.throws(() => l.start({ ...a, scope: 'dev' }), /每日调用/)
    assert.equal(l.report('*').month.usd, 0.002)
  } finally {
    store.db.close()
  }
})

test('交接按轮记录与原答复关联，手动回填不把私密结果塞进上下文，旧操作不可重放', async (t) => {
  const store = new Store(':memory:', secret())
  const directory = realpathSync(tmpdir())
  const runtime = new Runtime(store, {
    roots: [directory],
    files: { claude: 'stub' },
    run: async (_f, p, o) => {
      o.native('test-native')
      o.finish('reply', 'result-' + p.text)
      o.usage({ input: 100, output: 2 })
    },
  })
  const hub = new Hub(store)
  const app = appFor(hub, { runtime })
  t.after(async () => {
    await app.close()
    store.db.close()
  })
  const admin = store.accounts.get('admin')!
  const bot = hub.saveBot(admin, {
    id: '',
    name: '问答',
    enabled: true,
    backend: 'faq',
    users: [],
    rules: [],
    skills: [],
    prompt: '',
  })
  const s = hub.create(admin, { bot: bot.id })
  const m = store.add(s.id, { role: 'assistant', body: '检查文档' })
  const cookies = { egri_native: store.ticket('admin') }
  const post = (url: string, payload: object) =>
    app.inject({ method: 'POST', url: '/api/' + url, payload, cookies })
  const get = (url: string) => app.inject({ url: '/api/' + url, cookies })
  const target = (
    runtime.request({ op: 'spawn', id: 'local', directory, agent: 'claude' }) as { id: string }
  ).id
  assert.equal((await post('task', { id: s.id, title: '检查', origin: m.id })).statusCode, 200)
  const task = store.sessions.get(s.id)!.tasks![0].id
  const input = { op: 'draft', target, source: s.id, task, access: '', epoch: '', text: 'first' }
  const work = await post('work', input)
  assert.equal(work.statusCode, 200)
  assert.equal((await post('work', input)).statusCode, 409)
  const draft = runtime.detail(target).reviewDraft!
  assert.equal(store.ledger.report('*').today.n, 0)
  const send = { op: 'send', id: target, reviewRevision: draft.revision, text: 'first' }
  await runtime.request(send)
  await tick()
  assert.throws(() => runtime.request(send))
  await runtime.request({ op: 'send', id: target, text: 'second' })
  await tick()
  const item = (await get('work?id=' + work.json().id)).json().items[0]
  assert.equal(item.answer, m.id)
  assert.equal(item.result, 'result-first')
  assert.equal(store.sessions.get(s.id)!.tasks![0].done, false)
  const save = {
    op: 'save',
    id: item.id,
    revision: item.revision,
    close: true,
    note: 'private verification',
    reply: '对外摘要',
  }
  assert.equal((await post('work', save)).statusCode, 200)
  assert.equal((await post('work', save)).statusCode, 409)
  assert.equal(store.sessions.get(s.id)!.tasks![0].done, true)
  assert.equal(store.history(s.id).length, 1)
  assert.equal((await app.inject({ url: '/api/work' })).statusCode, 401)
  assert.equal((await app.inject({ url: '/api/calls?scope=*' })).statusCode, 401)
})

test('仅本人能改预算和停止任务，旧请求不能覆盖设置或停止后续轮次', async (t) => {
  const store = new Store(':memory:', secret())
  const directory = realpathSync(tmpdir())
  const hub = new Hub(store)
  const runtime = new Runtime(store, {
    roots: [directory],
    files: { claude: 'stub' },
    run: async (_f, _p, _o, sig) =>
      new Promise((resolve) => sig.addEventListener('abort', () => resolve('中断'))),
  })
  const app = appFor(hub, { runtime })
  t.after(async () => {
    await app.close()
    store.db.close()
  })
  const admin = store.accounts.get('admin')!
  store.accounts.put({ ...admin, id: 'other', role: 'admin', digest: 'other' })
  const cookies = { egri_native: store.ticket('admin') }
  const url = '/api/calls?scope=dev'
  const other = { egri_native: store.ticket('other') }
  const audit = '/api/assistant/audit'
  assert.equal((await app.inject({ url: audit })).statusCode, 401)
  assert.equal((await app.inject({ url: audit, cookies: other })).statusCode, 403)
  const response = await app.inject({ url: audit, cookies })
  assert.equal(response.statusCode, 200)
  assert.deepEqual(response.json(), [])
  assert.match(response.headers['cache-control'] as string, /no-store/)
  assert.equal((await app.inject({ url, cookies: other })).statusCode, 403)
  const post = (payload: object, c = cookies) =>
    app.inject({ url: '/api/calls', cookies: c, method: 'POST', payload })
  const { version, limits } = (await app.inject({ url, cookies })).json()
  const fields = { op: 'limits', version, scope: 'dev', limits: { ...limits, burst: 1 } }
  assert.equal((await post(fields, other)).statusCode, 403)
  assert.equal((await post(fields)).statusCode, 200)
  assert.equal((await post(fields)).statusCode, 409)
  const id = (runtime.request({ op: 'spawn', id: 'local', directory, agent: 'claude' }) as { id: string })
    .id
  await runtime.request({ op: 'send', id, text: 'test' })
  const [call] = store.ledger.report('dev').rows
  const stop = { op: 'stop', id: call.id }
  assert.equal((await post(stop, other)).statusCode, 403)
  assert.equal((await post(stop)).statusCode, 200)
  await tick()
  assert.equal(runtime.detail(id).interrupted, true)
  assert.equal((await post(stop)).statusCode, 409)
  assert.throws(() => runtime.request({ op: 'send', id, text: 'next' }), /一分钟/)
  assert.equal(store.ledger.report('dev').today.n, 1)
  assert.equal(store.ledger.report('dev').alerts.length, 1)
})

test('排队的交接只关联消费该项的轮次，审批有来源，按需起草只能看到核对内容', async (t) => {
  const store = new Store(':memory:', secret())
  const directory = realpathSync(tmpdir())
  const hub = new Hub(store)
  const notes: string[] = []
  hub.personal = async (j) => {
    assert.equal(j.idleOnly, true)
    assert.equal(j.timing?.idleMinutes, 30)
    notes.push(j.prompt)
    return { answer: JSON.stringify({ answer: 'draft', memory: { action: 'invalid', text: 'PRIVATE' } }) }
  }
  let release!: () => void
  const runtime = new Runtime(store, {
    roots: [directory],
    files: { claude: 'stub' },
    run: async (_f, p, o) => {
      o.native('current')
      if (p.text === 'first')
        await new Promise<void>((resolve) => {
          release = resolve
        })
      else await new Promise<void>((resolve) => o.ask('req', 'Bash', { command: 'test' }, () => resolve()))
      o.finish('answer', 'confidential-' + p.text)
    },
  })
  const app = appFor(hub, { runtime })
  t.after(async () => {
    release?.()
    await app.close()
    store.db.close()
  })
  const user = store.accounts.get('admin')!
  const bot = hub.saveBot(user, {
    id: '',
    name: '测试',
    enabled: true,
    users: [],
    prompt: 'private',
    skills: [],
    rules: [],
    backend: 'personal',
  })
  const s = hub.create(user, { bot: bot.id })
  const answer = store.add(s.id, { role: 'assistant', body: 'private answer' })
  const target = (
    runtime.request({ op: 'spawn', id: 'local', directory, agent: 'claude' }) as { id: string }
  ).id
  const cookies = { egri_native: store.ticket('admin') }
  const post = (url: string, payload: object) =>
    app.inject({ method: 'POST', url: '/api/' + url, cookies, payload })
  const draft = await post('work', {
    op: 'draft',
    target,
    answer: answer.id,
    source: s.id,
    text: 'next',
    epoch: '',
    access: '',
  })
  const detail = async () =>
    (await app.inject({ url: '/api/work?id=' + draft.json().id, cookies })).json().items[0]
  await runtime.request({ op: 'send', id: target, text: 'first' })
  await runtime.request({
    op: 'send',
    id: target,
    text: 'next',
    delivery: 'queue',
    reviewRevision: runtime.detail(target).reviewDraft!.revision,
  })
  assert.equal((await detail()).state, 'queued')
  release()
  await tick()
  const req = runtime.approvals(target)[0]
  await runtime.request({ op: 'decide', id: target, request: req.id, allow: true })
  await tick()
  const w = await detail()
  assert.equal(w.result, 'confidential-next')
  assert.deepEqual(w.approvals, [{ source: 'web', result: 'allowed' }])
  assert.equal(notes.length, 0)
  const input = {
    id: w.id,
    revision: w.revision,
    note: 'reviewed note',
    writer: w.writer,
    backend: w.backend,
  }
  assert.equal((await post('work-reply', { ...input, note: 'password=example' })).statusCode, 400)
  assert.equal((await post('work-reply', input)).json().response, 'draft')
  assert.deepEqual(notes, ['reviewed note'])
  assert.equal(store.history(s.id).length, 1)
  store.sessions.put({ ...s, codeVersion: 'changed' })
  assert.equal(await detail(), undefined)
  assert.equal((await post('work-reply', input)).statusCode, 409)
})
