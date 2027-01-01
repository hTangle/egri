import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scheduleBinding } from '../shared.ts'
import { join } from 'node:path'
import { realpathSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { setImmediate as tick } from 'node:timers/promises'
import { Store, secret } from '../server/store.ts'
import { FeishuOutbox } from '../server/feishu-outbox.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { Hub } from '../server/hub.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { appFor } from '../server/app.ts'
import { workProgress } from '../server/work-progress.ts'
import { assistantSession, type Assistant } from '../server/assistant.ts'
import { trackingForTurn } from '../server/assistant-tracking.ts'

function fixture() {
  const store = new Store(':memory:', secret())
  const directory = realpathSync(tmpdir())
  const hub = new Hub(store)
  let payloadForTurn: object = {},
    calls = 0
  hub.personal = async (job) => {
    calls++
    assert.match(job.system!, /egriTask/)
    return 'answer' in payloadForTurn
      ? { answer: JSON.stringify(payloadForTurn) }
      : { assistantCalls: { egri_task: payloadForTurn as Record<string, unknown> } }
  }
  const runtime = new Runtime(store, {
    roots: [directory],
    files: { claude: 'stub' },
    run: async (_, p, o) => {
      o.native('task-test')
      if (p.text === '测试审批') {
        await tick()
        await tick()
        await new Promise<void>((done) =>
          o.ask('request', 'Write', { file: 'never-publish-this-command' }, () => done()),
        )
      }
      o.finish('reply', 'protected-' + p.text)
      o.usage({ input: 32, output: 8, cacheRead: 12 })
    },
  })
  const app = appFor(hub, { runtime })
  const admin = store.accounts.get('admin')!
  store.accounts.put({ ...admin, id: 'secondary', role: 'admin', digest: 'secondary' })
  const bot = hub.saveBot(admin, {
    id: '',
    name: '个人助手',
    enabled: true,
    users: [],
    prompt: '',
    skills: [],
    rules: [],
    backend: 'personal',
  })
  const s = hub.create(admin, { bot: bot.id })
  const target = (
    runtime.request({ op: 'spawn', id: 'local', agent: 'claude', directory }) as { id: string }
  ).id
  const cookies = { egri_native: store.ticket('admin') }
  const get = (url = 'tasks') => app.inject({ url: '/api/' + url, cookies })
  const post = (payload: object) => app.inject({ method: 'POST', url: '/api/work', cookies, payload })
  const ask = async (payload: object) => {
    payloadForTurn = payload
    hub.post(store.sessions.get(s.id)!, '请跟进任务')
    await tick()
    assert.equal(store.sessions.get(s.id)!.job, undefined)
    return store.history(s.id).at(-1)?.body
  }
  const send = async () => {
    const draft = runtime.detail(target).reviewDraft!
    await runtime.request({ op: 'send', id: target, reviewRevision: draft.revision, text: draft.text })
    await tick()
  }
  const close = async () => {
    await app.close()
    store.db.close()
  }
  return { hub, store, s, target, runtime, app, get, post, ask, send, close, calls: () => calls, bot }
}
test('任务中心仅向本人开放，跟踪动作只用该轮回答，跨会话和过期请求无效', async (t) => {
  const { store, s, app, get, ask, calls, close } = fixture()
  t.after(close)
  assert.equal((await app.inject({ url: '/api/tasks' })).statusCode, 401)
  assert.equal(
    (await app.inject({ url: '/api/tasks', cookies: { egri_native: store.ticket('secondary') } }))
      .statusCode,
    403,
  )
  assert.match((await ask({ egriTask: 'track', title: '修复加法' }))!, /已跟踪/)
  assert.match((await ask({ egriTask: 'track', title: '修复加法' }))!, /已在跟踪/)
  assert.equal((await get()).json().items.length, 1)
  assert.match((await ask({ egriTask: 'pause', ref: 1 }))!, /已暂停/)
  assert.equal((await get()).json().items[0].paused, true)
  const before = trackingForTurn(store, store.sessions.get(s.id)!)
  assert.match((await ask({ egriTask: 'resume', ref: 1 }))!, /已恢复/)
  assert.match(before.apply({ egriTask: 'pause', ref: 1 }, true), /未更改/)
  assert.match((await ask({ egriTask: 'pause', ref: 1, source: 'other' }))!, /未更改/)
  assert.equal(calls(), 5)
  assert.equal(store.sessions.get(s.id)!.tasks![0].paused, false)
  assert.equal(store.ledger.report('dev').today.n, 0)
  store.sessions.put({ ...store.sessions.get(s.id)!, groupRoom: true })
  assert.equal((await get()).json().items.length, 0)
})
test('咨询交接按真实轮次跟踪，失败须重修，验证通过方可回填，不复制开发正文', async (t) => {
  const { store, s, target, ask, get, post, send, close, bot } = fixture()
  t.after(close)
  await ask({ egriTask: 'track', title: '修复加法' })
  const task = store.sessions.get(s.id)!.tasks![0].id
  const { id } = (
    await post({ op: 'draft', source: s.id, task, target, text: 'fix', access: '', epoch: '' })
  ).json()
  const notices = async () => (await get('task-notices')).json().items
  const info = async () => (await get('work?id=' + id)).json().items[0]
  const action = async (payload: object) => post({ id, revision: (await info()).revision, ...payload })
  assert.equal((await action({ op: 'next', stage: 'verify', text: 'test' })).statusCode, 409)
  await send()
  assert.equal((await get()).json().items.length, 1)
  assert.equal((await info()).phase, 'verify')
  assert.equal((await notices()).length, 1)
  assert.equal((await notices())[0].label, '开发已结束，请验证')
  assert.equal((await action({ op: 'watch', paused: true })).statusCode, 200)
  assert.deepEqual(await notices(), [])
  assert.equal((await action({ op: 'watch', paused: false })).statusCode, 200)
  assert.deepEqual(await notices(), [])
  assert.match((await ask({ egriTask: 'status' }))!, /待验证/)
  const next = { op: 'next', id, revision: (await info()).revision, stage: 'verify', text: 'check' }
  assert.equal((await post(next)).statusCode, 200)
  assert.equal((await post(next)).statusCode, 409)
  await send()
  assert.equal((await info()).phase, 'confirm')
  assert.equal((await notices())[0].label, '验证已结束，请核对结果')
  assert.ok(!(await get('task-notices')).body.includes('protected-'))
  assert.equal((await info()).result, 'protected-check')
  assert.equal((await info()).previous[0].result, 'protected-fix')
  const closeTask = { op: 'save', close: true, note: 'verified', reply: 'safe' }
  assert.equal((await action(closeTask)).statusCode, 409)
  const verdict = { op: 'verdict', passed: false, note: 'test failed', reply: '' }
  assert.equal((await action(verdict)).statusCode, 200)
  assert.equal((await info()).phase, 'blocked')
  assert.equal((await notices())[0].kind, 'failed')
  assert.equal((await action(closeTask)).statusCode, 409)
  for (const stage of ['develop', 'verify']) {
    assert.equal((await action({ op: 'next', stage, text: 'again-' + stage })).statusCode, 200)
    await send()
  }
  assert.equal((await action({ ...verdict, note: 'passed', passed: true })).statusCode, 200)
  assert.equal((await info()).phase, 'reply')
  assert.equal((await notices())[0].kind, 'attention')
  assert.equal((await action(closeTask)).statusCode, 200)
  assert.equal((await info()).phase, 'done')
  assert.equal((await notices())[0].kind, 'done')
  assert.equal((await info()).previous[1].note, 'test failed')
  assert.equal((await get()).json().items[0].tokens, 160)
  assert.equal(store.sessions.get(s.id)!.tasks![0].done, true)
  assert.equal(JSON.stringify(store.history(s.id)).includes('protected-'), false)
  assert.equal((await get()).body.includes('protected-'), false)
  store.bots.put({ ...store.bots.get(bot.id)!, enabled: false })
  assert.equal(await info(), undefined)
  assert.deepEqual(await notices(), [])
  assert.equal(
    (await get()).json().items.some((r: { id: string }) => r.id === id),
    false,
  )
})
test('重启中断或没有结算的轮次不标完成，不自动重跑，不虚报用量', async (t) => {
  const { store, s, bot, target, close } = fixture()
  t.after(close)
  const w = {
    id: 'x',
    turn: 'missing',
    state: 'started' as const,
    bot: bot.id,
    source: s.id,
    target,
    route: '',
    revision: 'x',
    created: Date.now(),
  }
  const p = workProgress(store, w)
  assert.equal(p.phase, 'blocked')
  assert.equal(p.rounds[0].tokens, undefined)
  assert.equal(store.ledger.report('dev').today.n, 0)
})

test('压缩和恢复续接与原开发轮次合计，只压缩成功不能视为恢复成功', async (t) => {
  const { store, close, s, target, bot } = fixture()
  t.after(close)
  const w = {
    id: 'x',
    turn: 'original',
    state: 'started' as const,
    bot: bot.id,
    source: s.id,
    target,
    route: '',
    revision: 'x',
    created: Date.now(),
  }
  const base = { scope: 'dev', session: target, agent: 'claude' }
  store.ledger.start({ ...base, job: 'original', source: '网页开发' })
  store.ledger.finish('original', 'failed', { input: 12, output: 2 }, 'compact')
  store.ledger.start({ ...base, job: 'compressed', origin: 'original', source: '压缩恢复' })
  store.ledger.finish('compressed', 'done', { input: 15, output: 5 })
  assert.equal(workProgress(store, w).phase, 'blocked')
  store.ledger.start({ ...base, job: 'resume', origin: 'original', source: '恢复续接' })
  assert.equal(workProgress(store, w).phase, 'running')
  store.ledger.finish('resume', 'done', { input: 21, output: 1 })
  const p = workProgress(store, w)
  assert.equal(p.phase, 'verify')
  assert.equal(p.rounds[0].tokens, 56)
  assert.equal(p.rounds[0].input, 48)
  assert.equal(p.rounds[0].output, 8)
  assert.equal(p.rounds[0].cached, undefined)
})
test('定时任务跟随已有管理入口暂停和取消，读取列表没有模型调用', async (t) => {
  const { store, target, runtime, get, close } = fixture()
  t.after(close)
  const tool = runtime.schedules.agent(
    target,
    scheduleBinding(runtime.detail(target).session),
    'test-turn',
    '计划任务',
    'Asia/Shanghai',
    () => {},
  )
  assert.ok(!tool.call({ action: 'create', text: '计划任务', quote: '计划任务', afterMinutes: 60 }).error)
  const first = async () => (await get()).json().items[0]
  assert.equal((await first()).phase, 'planned')
  for (const action of ['pause', 'cancel']) {
    const { id, revision } = JSON.parse(
      String(store.db.prepare('SELECT json FROM runtime_schedules').get()?.json),
    )
    runtime.request({ op: 'schedule', action, id, revision })
    if (action === 'pause') assert.equal((await first()).phase, 'paused')
  }
  assert.equal(await first(), undefined)
  assert.equal(store.ledger.report('*').today.n, 0)
})
test('真实 SQLite 重新打开后中断的交接仍需人工跟进，审批失效且不重复执行', async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-job-restart-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = join(dir, 'tasks.sqlite'),
    token = secret()
  let invokes = 0
  const start = () => {
    const store = new Store(db, token)
    const runtime = new Runtime(store, {
      roots: [dir],
      files: { claude: 'stub' },
      run: async () => {
        invokes++
      },
    })
    const hub = new Hub(store)
    const app = appFor(hub, { runtime })
    return { store, hub, app, runtime }
  }
  const before = start()
  try {
    const admin = before.store.accounts.get('admin')!
    const bot = before.hub.saveBot(admin, {
      id: '',
      name: '问答',
      enabled: true,
      users: [],
      prompt: '',
      skills: [],
      rules: [],
      backend: 'faq',
    })
    const s = before.hub.create(admin, { bot: bot.id })
    const { id } = before.runtime.request({
      op: 'spawn',
      id: 'local',
      agent: 'claude',
      directory: dir,
    }) as { id: string }
    before.store.work.put({
      id: 'link',
      bot: bot.id,
      source: s.id,
      revision: 'rev',
      route: '',
      target: id,
      turn: 'step',
      state: 'started',
      created: Date.now(),
    })
    before.store.ledger.start({
      scope: 'dev',
      session: id,
      agent: 'claude',
      job: 'step',
      source: '网页开发',
    })
    before.store.db
      .prepare(
        "INSERT INTO runtime_approval_audit(request,session,turn,origin,digest,created) VALUES('r',?,'step','web','digest',?)",
      )
      .run(id, Date.now())
    assert.equal(workProgress(before.store, before.store.work.get('link')!).phase, 'pending')
  } finally {
    await before.app.close()
    before.store.db.close()
  }
  const after = start()
  try {
    const cookies = { egri_native: after.store.ticket('admin') }
    for (let i = 0; i < 2; i++) {
      const res = await after.app.inject({ url: '/api/tasks', cookies })
      assert.equal(res.json().items[0].phase, 'blocked')
      assert.equal(res.json().items.length, 1)
    }
    assert.equal(
      after.store.db.prepare("SELECT result FROM runtime_approval_audit WHERE request='r'").get()?.result,
      'closed',
    )
    const notices = (await after.app.inject({ url: '/api/task-notices', cookies })).json().items
    assert.equal(notices.length, 1)
    assert.equal(notices[0].kind, 'failed')
    assert.equal(
      (
        await after.app.inject({
          url: '/api/task-notices',
          method: 'POST',
          cookies,
          payload: { ids: [notices[0].id] },
        })
      ).statusCode,
      200,
    )
    assert.equal(invokes, 0)
  } finally {
    await after.app.close()
    after.store.db.close()
  }
  const next = start()
  try {
    const cookies = { egri_native: next.store.ticket('admin') }
    assert.equal((await next.app.inject({ url: '/api/task-notices', cookies })).json().items[0].read, true)
  } finally {
    await next.app.close()
    next.store.db.close()
  }
})

test('任务提醒只供本人读取，按实际轮次去重，批量已读不覆盖新事件', async (t) => {
  const { store, target, app, close, get } = fixture()
  t.after(close)
  const url = '/api/task-notices',
    cookies = { egri_native: store.ticket('admin') }
  const secondary = { egri_native: store.ticket('secondary') }
  for (const path of [url, url + '/events']) {
    assert.equal((await app.inject({ url: path })).statusCode, 401)
    assert.equal((await app.inject({ url: path, cookies: secondary })).statusCode, 403)
  }
  const finish = (job: string, state: string) => {
    store.ledger.start({ scope: 'dev', job, session: target, agent: 'claude', source: '网页开发' })
    store.ledger.finish(job, state)
  }
  const notices = async () => (await get('task-notices')).json().items
  assert.deepEqual(await notices(), [])
  finish('completed', 'done')
  const a = (await notices())[0]
  assert.ok(!a.read && a.kind === 'done' && a.target === target)
  finish('failed', 'failed')
  const payload = { ids: [a.id, '1'.repeat(32)] }
  assert.equal((await app.inject({ method: 'POST', url, cookies: secondary, payload })).statusCode, 403)
  for (let n = 0; n < 2; n++)
    assert.equal((await app.inject({ method: 'POST', url, cookies, payload })).statusCode, 200)
  assert.deepEqual(
    (await notices()).map((r: { kind: string; read: boolean }) => [r.kind, r.read]),
    [
      ['failed', false],
      ['done', true],
    ],
  )
  assert.deepEqual(Object.keys(store.accounts.get('admin')!.taskInbox!.read), [a.id])
  assert.ok(!(await get('state')).body.includes('taskInbox'))
  assert.equal(store.ledger.report('dev').today.n, 2)
})

for (const memory of [false, true]) {
  test(
    '待办变化只更新当轮数据，保持系统指令和会话范围稳定，长期记忆' + (memory ? '开启' : '关闭'),
    async (t) => {
      const { store, hub, s, ask, close } = fixture()
      t.after(close)
      hub.personalMemory = memory
      const title = '核对金额 T703'
      await ask({ egriTask: 'track', title })
      const jobs: Parameters<Assistant>[0][] = []
      hub.personal = async (job) => {
        jobs.push(job)
        return {
          assistantCalls: { egri_task: { egriTask: jobs.length === 1 ? 'pause' : 'status', ref: 1 } },
        }
      }
      assert.match((await ask({}))!, /已暂停/)
      assert.match((await ask({}))!, /已暂停/)
      assert.equal(jobs.length, 2)
      assert.ok(assistantSession(jobs[0]))
      assert.equal(assistantSession(jobs[0]), assistantSession(jobs[1]))
      assert.equal(jobs[0].system, jobs[1].system)
      for (const [index, job] of jobs.entries()) {
        assert.ok(!job.system!.includes(title))
        assert.equal(job.prompt.split(title).length, 2)
        const data = JSON.parse(job.prompt)
        assert.equal(Array.isArray(data), !memory)
        const message = memory ? data : data.at(-1)
        assert.equal(memory ? message.question : message.content, '请跟进任务')
        if (memory) {
          assert.deepEqual(message.tasks, [{ ref: 1, title }])
          assert.deepEqual(message.pausedRefs, index ? [1] : [])
          assert.deepEqual(message.doneRefs, [])
        } else {
          assert.deepEqual(message.tasks, [
            { ref: 1, title, done: false, paused: !!index, readOnly: false },
          ])
        }
      }
      assert.ok(store.sessions.get(s.id)?.tasks?.[0].paused)
    },
  )
}

test('任务记忆跨网页咨询只读，关闭、暂停、撤销、切换助手或群聊均不召回', async (t) => {
  const { store, bot, s, hub, app, ask, get, close } = fixture()
  t.after(close)
  hub.personalMemory = true
  store.bots.put({ ...store.bots.get(bot.id)!, privateMemory: 'manual' })
  const user = store.accounts.get('admin')!
  const other = hub.create(user, { bot: bot.id })
  const tracked = '修复税率问题'
  await ask({ egriTask: 'track', title: tracked })
  const row = (await get()).json().items[0]
  assert.equal(row.remembered, false)
  const change = async (body: object) =>
    (
      await app.inject({
        method: 'POST',
        url: '/api/task',
        cookies: { egri_native: store.ticket('admin') },
        payload: { id: s.id, task: row.id, ...body },
      })
    ).statusCode
  const turn = () => trackingForTurn(store, store.sessions.get(other.id)!, hub)
  assert.ok(!turn().tasks.some((item) => item.title === tracked))
  assert.equal(await change({ remembered: true }), 200)
  assert.ok(turn().tasks.some((item) => item.title === tracked))
  assert.match(turn().apply({ egriTask: 'status', ref: 1 }, true), /修复税率问题.*待安排/)
  assert.match(turn().apply({ egriTask: 'pause', ref: 1 }, true), /未更改/)
  for (const fields of [
    { groupRoom: true },
    { links: [{ group: true }] },
    { inbox: 'feishu' },
    { owner: 'secondary' },
    { bot: 'other' },
    { teamSources: ['x'] },
    { codeVersion: 'old' },
  ]) {
    assert.ok(
      !trackingForTurn(store, { ...other, ...fields } as typeof other, hub).tasks.some(
        (item) => item.title === tracked,
      ),
    )
  }
  assert.equal(await change({ paused: true }), 200)
  assert.ok(!turn().tasks.some((item) => item.title === tracked))
  assert.equal(await change({ paused: false }), 200)
  const before = turn()
  store.bots.put({ ...store.bots.get(bot.id)!, privateMemory: 'off' })
  assert.ok(!turn().tasks.some((item) => item.title === tracked))
  assert.ok(!before.apply({ egriTask: 'status' }, true).includes(tracked))
  assert.equal(await change({ remembered: false }), 200)
  assert.equal(await change({ remembered: true }), 403)
  store.bots.put({ ...store.bots.get(bot.id)!, privateMemory: 'auto' })
  assert.ok(!turn().tasks.some((item) => item.title === tracked))
  const created = trackingForTurn(store, store.sessions.get(s.id)!, hub)
  assert.match(created.apply({ egriTask: 'track', title: '跟进账单' }, true), /已记住任务/)
  assert.ok(turn().tasks.some((item) => item.readOnly && item.title === '跟进账单'))
  store.sessions.put({ ...store.sessions.get(s.id)!, archived: true })
  assert.ok(!turn().tasks.some((item) => item.title === '跟进账单'))
})

function inboxFixture() {
  const f = fixture()
  const { hub, bot, store, target, app, get } = f
  const reports: { owner: string; text: string; uuid?: string }[] = []
  let online = true
  hub.platformBots.feishu = bot.id
  const bind = (feishu: string) => store.accounts.put({ ...store.accounts.get('admin')!, ids: { feishu } })
  bind('ou_owner')
  const outbox = (hub.outbox = new FeishuOutbox(
    store,
    () => 'isolated',
    () => online,
  ))
  hub.topicPort = () => ({
    start: async () => assert.fail('禁止开话题'),
    reply: async () => assert.fail('禁止在会话内发送'),
    ownerReport: async (owner, text, uuid, excerpt) => {
      reports.push({ owner, text: [text, excerpt].filter(Boolean).join('\n'), uuid })
    },
  })
  const status = async () => (await get('task-notices')).json().delivery
  const set = async (mode: string, user = 'admin', revision?: string) =>
    app.inject({
      url: '/api/task-notices/feishu',
      method: 'POST',
      cookies: { egri_native: store.ticket(user) },
      payload: { mode, revision: revision ?? (await status()).revision },
    })
  const finish = (job: string, source = '网页开发', state = 'done') => {
    store.ledger.start({ scope: 'dev', job, session: target, agent: 'claude', source })
    store.ledger.finish(job, state)
  }
  const flush = async () => {
    await tick()
    await tick()
    await tick()
  }
  return {
    ...f,
    status,
    set,
    bind,
    finish,
    flush,
    outbox,
    reports,
    network: (up: boolean) => {
      online = up
      outbox.wake()
    },
  }
}
test('私聊通知仅本人开启，不追发、不重复、不投递话题，离线重连复查绑定', async (t) => {
  const { status, set, bind, finish, flush, network, outbox, store, reports, close } = inboxFixture()
  t.after(async () => {
    outbox.close()
    await close()
  })
  const initial = await status()
  assert.equal(initial.mode, 'off')
  assert.equal(initial.available, true)
  finish('old')
  await flush()
  assert.equal(reports.length, 0)
  assert.equal((await set('all', 'secondary')).statusCode, 403)
  assert.equal((await set('all')).statusCode, 200)
  assert.equal((await set('off', 'admin', initial.revision)).statusCode, 409)
  await delay(5)
  finish('topic', '飞书话题')
  finish('delegated', '私聊派发')
  finish('one')
  await flush()
  assert.equal(reports.length, 1)
  assert.equal(reports[0].owner, 'ou_owner')
  assert.ok(reports[0].uuid)
  assert.match(reports[0].text, /已完成/)
  store.signalTasks()
  await flush()
  assert.equal(reports.length, 1)
  network(false)
  finish('offline')
  await flush()
  assert.equal(outbox.pending().length, 1)
  network(true)
  await flush()
  assert.equal(reports.length, 2)
  assert.equal((await status()).last.state, 'sent')
  network(false)
  finish('change')
  await flush()
  bind('ou_other')
  network(true)
  await flush()
  assert.equal(reports.length, 2)
  assert.equal(outbox.pending().length, 0)
  assert.equal((await status()).changed, true)
})
test('任务私聊按范围投递，开发结果只摘录末次答复，不发送凭据或原始审批', async (t) => {
  const { set, finish, flush, reports, close, runtime, target, outbox, calls } = inboxFixture()
  t.after(async () => {
    outbox.close()
    await close()
  })
  assert.equal((await set('attention')).statusCode, 200)
  await delay(5)
  finish('skip')
  finish('failed', '网页开发', 'failed')
  await flush()
  assert.equal(reports.length, 1)
  assert.match(reports[0].text, /未完成/)
  assert.equal((await set('all')).statusCode, 200)
  await delay(5)
  await runtime.request({ op: 'send', id: target, text: '工作台检查' })
  await flush()
  assert.match(reports.at(-1)!.text, /结果摘录[^]*protected-工作台检查/)
  const block = '\n\n## 结果\n\n```js\n' + '  check()\n'.repeat(50) + '```\n末尾不可见'
  await runtime.request({ op: 'send', id: target, text: '演示' + block })
  await flush()
  const excerpt = reports.at(-1)!.text.split('结果摘录\n').at(-1)!
  assert.match(excerpt, /## 结果\n\n```js\n  check\(\)[^]*\n```\n\n…$/)
  assert.doesNotMatch(excerpt, /末尾不可见/)
  await runtime.request({ op: 'send', id: target, text: '查看 /home/someone/work/foo.ts 和 src/foo.ts:12' })
  await flush()
  assert.doesNotMatch(reports.at(-1)!.text, /someone/)
  assert.match(reports.at(-1)!.text, /src\/foo.ts:12/)
  await runtime.request({ op: 'send', id: target, text: '密码不可共享' })
  await flush()
  assert.match(reports.at(-1)!.text, /无法安全展示/)
  assert.ok(!JSON.stringify(reports).includes('密码不可共享'))
  assert.equal(calls(), 0)
  assert.equal(outbox.pending().length, 0)
  assert.equal((await set('off')).statusCode, 200)
  const count = reports.length
  finish('later')
  await flush()
  assert.equal(reports.length, count)
})

test('未打开工作台也能收到开发进度和审批提醒，已处理的审批不在重连后补送', async (t) => {
  const { set, reports, flush, runtime, target, outbox, network, close } = inboxFixture()
  t.after(async () => {
    outbox.close()
    await close()
  })
  assert.equal((await set('all')).statusCode, 200)
  await delay(5)
  for (const offline of [false, true]) {
    network(!offline)
    await runtime.request({ op: 'send', id: target, text: '测试审批' })
    await flush()
    await flush()
    const [a] = runtime.approvals(target)
    assert.ok(a)
    if (!offline) {
      assert.match(reports[0].text, /开发任务执行中/)
      assert.match(reports[1].text, /需要你审批/)
      assert.ok(!reports[1].text.includes('never-publish'))
    }
    await runtime.request({ op: 'decide', id: target, request: a.id, allow: false })
    await flush()
    network(true)
    await flush()
  }
  assert.equal(reports.filter((r) => r.text.includes('需要你审批')).length, 1)
  assert.equal(reports.filter((r) => r.text.includes('开发任务执行中')).length, 1)
  assert.equal(outbox.pending().length, 0)
})

test('原咨询只投影已确认的回复，不写入历史，防止跨会话、过期、改写和撤权后访问', async (t) => {
  const { store, s, target, ask, get, post, send, close, bot, hub } = fixture()
  t.after(close)
  await ask({ egriTask: 'track', title: '校正格式', acceptance: '金额保留两位小数' })
  const task = store.sessions.get(s.id)!.tasks![0].id
  assert.equal((await get()).json().items[0].acceptance, '金额保留两位小数')
  const { id } = (
    await post({ op: 'draft', source: s.id, task, target, text: 'fix', epoch: '', access: '' })
  ).json()
  const feed = async (source = s.id) => (await get('task-followup?source=' + source)).json().items
  const current = async () => (await get('work?id=' + id)).json().items[0].revision
  const act = async (values: object) => post({ id, revision: await current(), ...values })
  const finish = {
    op: 'save',
    close: true,
    returnReply: true,
    note: 'private note',
    reply: '已核对两位小数',
  }
  await send()
  assert.equal((await act(finish)).statusCode, 409)
  assert.equal((await feed())[0].phase, 'verify')
  await act({ op: 'next', stage: 'verify', text: 'check' })
  await send()
  assert.equal((await act(finish)).statusCode, 409)
  await act({ op: 'verdict', passed: true, note: '内部验证', reply: '未确认的草稿' })
  assert.ok(!(await get('task-followup?source=' + s.id)).body.includes('未确认的草稿'))
  assert.equal((await act({ ...finish, reply: '/Users/example/private/notes.txt' })).statusCode, 400)
  assert.equal((await act(finish)).statusCode, 200)
  assert.equal((await act({ ...finish, reply: 'changed' })).statusCode, 409)
  assert.equal((await feed())[0].response, finish.reply)
  assert.ok(!JSON.stringify(await feed()).includes('private note'))
  assert.ok(!JSON.stringify(store.history(s.id)).includes(finish.reply))
  const other = hub.create(store.accounts.get('admin')!, { bot: bot.id })
  assert.deepEqual(await feed(other.id), [])
  store.sessions.put({ ...store.sessions.get(s.id)!, inbox: 'feishu' })
  assert.deepEqual(await feed(), [])
  store.sessions.put({ ...store.sessions.get(s.id)!, inbox: undefined, codeVersion: 'changed' })
  assert.deepEqual(await feed(), [])
})

test('已读交接只跟进一次，认领幂等，阶段改变或关闭后不再催办，不额外调用模型', async (t) => {
  const { app, store, s, target, ask, get, post, send, close, calls } = fixture()
  t.after(close)
  await ask({ egriTask: 'track', title: '检查金额' })
  const task = store.sessions.get(s.id)!.tasks![0].id
  const { id } = (
    await post({ op: 'draft', source: s.id, task, target, text: 'fix', epoch: '', access: '' })
  ).json()
  const notices = async () => (await get('task-notices')).json().items
  const mark = (n: string) =>
    app.inject({
      method: 'POST',
      url: '/api/task-notices',
      cookies: { egri_native: store.ticket('admin') },
      payload: { ids: [n] },
    })
  const policy = (minutes: number, user = 'admin') =>
    app.inject({
      method: 'POST',
      url: '/api/task-notices/follow',
      cookies: { egri_native: store.ticket(user) },
      payload: { minutes },
    })
  assert.equal((await policy(15, 'secondary')).statusCode, 403)
  assert.equal((await policy(5)).statusCode, 400)
  assert.equal((await get('task-notices')).json().followMinutes, 60)
  assert.equal((await policy(15)).statusCode, 200)
  await send()
  const original = (await notices())[0]
  const before = Date.now()
  assert.equal((await mark(original.id)).statusCode, 200)
  const read = (await notices())[0]
  assert.ok(read.read && read.remindAt >= before + 15 * 60000 && read.remindAt <= Date.now() + 15 * 60000)
  await mark(original.id)
  assert.equal((await notices())[0].remindAt, read.remindAt)
  const account = store.accounts.get('admin')!
  account.taskInbox!.follow![original.id] = Date.now() - 1
  store.accounts.put(account)
  const follow = (await notices())[0]
  assert.ok(follow.again && !follow.read && follow.id !== original.id)
  await mark(follow.id)
  assert.equal((await notices())[0].read, true)
  assert.equal((await notices())[0].remindAt, undefined)
  assert.equal(Object.keys(store.accounts.get('admin')!.taskInbox!.follow!).length, 1)
  const revision = (await get('work?id=' + id)).json().items[0].revision
  await post({ id, revision, op: 'next', stage: 'verify', text: 'check' })
  assert.deepEqual(await notices(), [])
  await send()
  const verify = (await notices())[0]
  assert.ok(!verify.again && !verify.read)
  await mark(verify.id)
  await policy(0)
  assert.equal((await notices())[0].remindAt, undefined)
  assert.equal((await notices())[0].read, true)
  assert.equal(calls(), 1)
})

test('咨询答复中误附的跟踪或记忆字段不执行、不替换正文，无论是否开启记忆', async (t) => {
  const { hub, s, store, ask, bot, calls, close } = fixture()
  t.after(close)
  const body = '先保存文件，再重新加载页面。'
  for (const enabled of [true, false]) {
    hub.personalMemory = enabled
    for (const extra of [
      { egriTask: { title: 'PRIVATE' } },
      { egriTask: 'track', title: 'PRIVATE', acceptance: 'PRIVATE' },
      { egriTask: 'develop', project: 'PRIVATE', title: 'PRIVATE', agent: 'claude' },
      { egriTask: 'status', ref: 'PRIVATE', memory: { action: 'add', text: 'PRIVATE' } },
      { doneRefs: 'PRIVATE', pausedRefs: [2] },
      { memory: { action: 'keep', used: [2] } },
    ]) {
      assert.equal(await ask({ answer: body, ...extra }), body)
      assert.ok(!store.sessions.get(s.id)?.tasks?.length)
      assert.deepEqual(store.memory.list(bot.id, 'admin'), [])
      assert.doesNotMatch(JSON.stringify(store.history(s.id, 2)), /PRIVATE/)
    }
  }
  assert.equal(calls(), 12)
  assert.equal(store.work.all().length, 0)
})

test('重复任务控制字段不授权任何操作，也不能谎报成功', async (t) => {
  const { hub, store, s, ask, close } = fixture()
  t.after(close)
  const turn = trackingForTurn(store, s, hub)
  assert.match(turn.apply('{"egriTask":"status","egriTask":"track","title":"PRIVATE"}', true), /未更改/)
  assert.doesNotMatch((await ask({ egriTask: 'track', answer: '已经为你跟踪 PRIVATE' }))!, /PRIVATE/)
  assert.ok(!store.sessions.get(s.id)?.tasks?.length)
})

test('输出旧版完整操作对象不能登记任务、查询管理员活动、写入记忆或派发开发', async (t) => {
  const { hub, s, store, close, bot } = fixture()
  t.after(close)
  for (const value of [
    { egriTask: 'track', title: '伪造待办' },
    { egriTask: 'develop', agent: 'claude', project: 'demo', title: '伪造派发' },
    { egriPrivacy: 'activity' },
    {
      answer: '**正常答复**',
      memory: { action: 'add', text: '偏好蓝色', kind: 'preference', used: [], evidence: '偏好蓝色' },
    },
  ]) {
    hub.personal = async () => ({ answer: JSON.stringify(value) })
    hub.post(store.sessions.get(s.id)!, '偏好蓝色')
    await tick()
    assert.ok(!store.sessions.get(s.id)?.tasks?.length)
    const message = store.history(s.id, 1)[0]
    assert.ok(!message.ownerActivity && !message.ownerConfig)
    if ('memory' in value) assert.equal(message.body, value.answer)
    assert.equal(store.memory.list(bot.id, 'admin').length, 0)
    assert.equal(store.work.all().length, 0)
  }
})
