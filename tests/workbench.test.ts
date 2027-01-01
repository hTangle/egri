import { test } from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as tick, setTimeout as wait } from 'node:timers/promises'
import { Store, key, secret, profile } from '../server/store.ts'
import { Hub } from '../server/hub.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { localProjects, projectPath } from '../server/runtime/projects.ts'
import { appFor } from '../server/app.ts'
import { command } from '../server/runner.ts'
import type { Bot, Member, Source, Snapshot } from '../shared.ts'
import type { Execute } from '../server/runtime/execute.ts'

function setup(t: TestContext, run?: Execute) {
  const store = new Store(':memory:', secret())
  const hub = new Hub(store)
  const owner = profile(store.accounts.get('admin')!)
  owner.ids = { feishu: 'dev' }
  hub.saveMember(owner, owner)
  const member: Member = {
    id: '',
    name: '团队成员',
    enabled: true,
    role: 'member',
    ids: { feishu: 'member' },
  }
  member.id = hub.saveMember(owner, member).id
  const directory = realpathSync(tmpdir())
  const runtime = new Runtime(store, {
    roots: [directory],
    files: { claude: 'test' },
    run:
      run ??
      (async () => {
        throw Error('unexpected run')
      }),
  })
  const app = appFor(hub, { runtime })
  const cookies = { egri_native: store.ticket('admin') }
  const guest = { egri_native: store.ticket(member.id) }
  const post = (path: string, payload: object, c = cookies) =>
    app.inject({ url: '/api/' + path, method: 'POST', cookies: c, payload })
  const index = async (c = cookies) =>
    (await app.inject({ url: '/api/state', cookies: c })).json() as Snapshot
  const start = () =>
    (runtime.request({ op: 'spawn', agent: 'claude', id: 'local', directory }) as { id: string }).id
  const event = (text: string, fields: Partial<Source> = {}): Source => ({
    id: key(),
    text,
    platform: 'feishu',
    sender: 'dev',
    chat: 'private',
    group: false,
    mention: false,
    ...fields,
  })
  const sent: { chat: string; text: string }[] = []
  hub.send = async (l, text) => {
    sent.push({ chat: l.chat, text })
  }
  const bot: Bot = {
    id: '',
    backend: 'faq',
    enabled: true,
    users: [member.id],
    name: '问答',
    prompt: '',
    rules: [],
    skills: [{ name: '问题', content: '答复' }],
  }
  t.after(async () => {
    await app.close()
    store.db.close()
  })
  return { store, hub, runtime, app, owner, member, post, index, guest, start, event, sent, bot }
}

test('共享工作台用同一账号创建机器人和原生会话，普通成员只能用获授权的机器人', async (t) => {
  const { hub, store, post, index, member, guest, bot, start } = setup(t)
  const id = start()
  assert.equal((await post('bot', bot)).statusCode, 403, '团队技能不得通过基础配置免审核发布')
  const created = await post('bot', { ...bot, skills: [] })
  assert.equal(created.statusCode, 200)
  assert.equal((await index()).bots.length, 1)
  assert.equal((await index()).runtime, true)
  assert.equal((await index(guest)).runtime, undefined)
  assert.ok((await post('create', { bot: created.json().id }, guest)).json().id)
  for (const op of ['index', 'chooseProject', 'detail'])
    assert.equal((await post('runtime', { op, id }, guest)).statusCode, 403)
  assert.equal((await post('bot', bot, guest)).statusCode, 403)
  const admin = { ...member, role: 'admin' as const }
  assert.throws(
    () => hub.saveMember(admin, { ...profile(store.accounts.get('admin')!), ids: { feishu: 'new-id' } }),
    /所有者/,
  )
  assert.equal((await post('bridge', { op: 'index' })).statusCode, 404)
})

test('私聊绑定开发会话时助手前缀独占段落，首行标题仍可渲染', async (t) => {
  const answer = '## 测试结果\n\n1. **通过**\n   - `demo`'
  const { hub, start, event } = setup(t, async (_, __, out) => {
    out.finish('final', answer)
  })
  const id = start()
  const sent: string[] = []
  hub.send = async (_, text, __, reply) => {
    if (reply?.markdown) sent.push(text)
  }
  await hub.dispatch(event('!use ' + id))
  await hub.dispatch(event('查看结果'))
  await tick()
  assert.deepEqual(sent, ['助手\n\n' + answer])
})

test('私聊接力处理运行中审批、去重、终稿、来源、撤权和归档，群聊不接入开发', async (t) => {
  const decisions: boolean[] = []
  let calls = 0
  const { runtime, hub, start, event, sent, owner } = setup(t, async (_, prompt, out) => {
    calls++
    out.native('native-id')
    out.delta('part', '草稿')
    if (prompt.text === '开始')
      await new Promise<void>((resolve) =>
        out.ask('tool', 'Edit', { file: 'example' }, (allow) => {
          decisions.push(allow)
          resolve()
        }),
      )
    out.finish('part', '终稿')
    return undefined
  })
  const id = start()
  await runtime.request({ op: 'send', id, text: '开始' })
  assert.ok(!(await hub.dispatch(event('!list', { sender: 'member' })))?.includes(id))
  assert.ok(!(await hub.dispatch(event('!list', { group: true, mention: true })))?.includes(id))
  assert.match(String(await hub.dispatch(event('!use ' + id))), /待审批/)
  const request = runtime.approvals(id)[0].id
  assert.match(String(await hub.dispatch(event('!status'))), /example/)
  await hub.dispatch(event('!approve ' + request, { sender: 'member' }))
  await hub.dispatch(event('!approve ' + request, { chat: 'other' }))
  assert.deepEqual(decisions, [])
  const approve = event('!approve ' + request)
  await Promise.all([hub.dispatch(approve), hub.dispatch(approve)])
  await tick()
  assert.deepEqual(decisions, [true])
  await assert.rejects(hub.dispatch(event('!reject ' + request)), /失效/)
  assert.deepEqual(
    sent.map((s) => s.text),
    ['助手 · 终稿'],
  )
  const q = event('接着做')
  await Promise.all([hub.dispatch(q), hub.dispatch(q)])
  await tick()
  assert.equal(calls, 2)
  assert.equal(runtime.detail(id).messages.find((m) => m.text === q.text)?.source, 'feishu')
  assert.equal(sent.length, 2)
  assert.ok(!sent.some((m) => m.text.includes('草稿') || m.text.includes('接着做')))
  assert.deepEqual(runtime.detail(id).session.links, ['feishu'])
  hub.saveMember(owner, { ...owner, ids: {} })
  assert.deepEqual(runtime.detail(id).session.links, [])
  hub.saveMember(owner, owner)
  await hub.dispatch(event('!use ' + id))
  await runtime.request({ op: 'action', id, action: 'archive' })
  assert.deepEqual(runtime.detail(id).session.links, [])
  await assert.rejects(hub.dispatch(event('!use ' + id)), /恢复/)
})

test('私聊切换到机器人立即撤销开发转发，解除关联阻止待发消息', async (t) => {
  const { hub, runtime, bot, event, start, owner, sent } = setup(t, async (_f, _p, out) => {
    out.native('thread')
    out.finish('a', '结果')
    return undefined
  })
  const id = start()
  const b = hub.saveBot(owner, bot)
  await hub.dispatch(event('!use ' + id))
  await hub.dispatch(event('!bot ' + b.id))
  assert.deepEqual(runtime.detail(id).session.links, [])
  await hub.dispatch(event('!use ' + id))
  assert.equal(hub.store.sessions.all()[0].links.length, 0)
  runtime.request({ op: 'send', id, text: '内容' })
  runtime.request({ op: 'unlink', id, platform: 'feishu' })
  await tick()
  assert.deepEqual(sent, [])
})

test('机器人草稿、暂停、关键词与群冷却控制真实投递路径', async (t) => {
  const { hub, owner, bot, event, store, sent } = setup(t)
  bot.policy = 'draft'
  bot.rules = [
    {
      platform: 'feishu',
      chat: 'group',
      activity: 'keyword',
      keywords: '问题,提问',
      cooldown: 60,
      reply: 'chat',
    },
  ]
  bot.id = hub.saveBot(owner, bot).id
  const group = (text: string) => event(text, { group: true, chat: 'group' })
  await hub.dispatch(group('普通聊天'))
  assert.equal(store.sessions.all().length, 0)
  await hub.dispatch(group('问题一'))
  await wait(300)
  const session = store.sessions.all()[0]
  assert.ok(store.history(session.id).at(-1)?.draft)
  assert.deepEqual(sent, [])
  bot.policy = 'auto'
  hub.saveBot(owner, bot)
  await hub.dispatch(group('问题二'))
  assert.equal(store.history(session.id).length, 2)
  bot.rules[0].cooldown = 0
  hub.saveBot(owner, bot)
  await hub.dispatch(group('问题三'))
  await wait(300)
  assert.deepEqual(sent, [{ chat: 'group', text: '答复' }])
  bot.policy = 'paused'
  hub.saveBot(owner, bot)
  await hub.dispatch(group('问题四'))
  assert.equal(store.history(session.id).length, 4)
})

test('个人助手不用项目工具，任务按会话隔离，技能需显式保存后才生效', async (t) => {
  const { hub, owner, bot, guest, post, index, member, store } = setup(t)
  const prompts: string[] = []
  hub.personal = async (job) => {
    assert.equal(job.project, undefined)
    assert.equal(job.resume, undefined)
    const args = command(job, 'personal')
    assert.equal(args[args.indexOf('--tools') + 1], '')
    assert.ok(
      args.includes('--safe-mode') &&
        args.includes('--strict-mcp-config') &&
        args.includes('--no-session-persistence'),
    )
    prompts.push(JSON.stringify(job))
    return { answer: '测试回复' }
  }
  bot.backend = 'personal'
  assert.throws(() => hub.saveBot(owner, bot), /不能授权/)
  bot.users = []
  bot.id = hub.saveBot(owner, bot).id
  assert.equal((await index(guest)).bots.length, 0)
  assert.throws(() => hub.create(member, { bot: bot.id }), /权限/)
  const { id } = hub.create(owner, { bot: bot.id })
  assert.equal((await post('task', { id, title: '提交修复' }, guest)).statusCode, 403)
  assert.equal((await post('task', { id, title: '提交修复' })).statusCode, 200)
  assert.equal((await post('task', { id, title: '提交修复' })).statusCode, 409)
  const task = store.sessions.get(id)!.tasks![0]
  await post('task', { id, task: task.id, done: true })
  await post('message', { id, body: '任务进度' })
  assert.ok(prompts[0].includes('提交修复'))
  assert.ok(!prompts[0].includes('新增技能'))
  const skill = { id, name: '新增技能', content: '检查清单' }
  assert.equal((await post('skill', skill)).statusCode, 200)
  assert.equal((await post('skill', skill)).statusCode, 409)
  const other = hub.create(owner, { bot: bot.id })
  await post('message', { id: other.id, body: '测试' })
  assert.ok(prompts[1].includes('新增技能') && !prompts[1].includes('提交修复'))
  assert.equal(store.sessions.get(id)?.tasks?.[0].done, true)
})

test('选择器只注册本机确认的目录，支持取消、重启、撤权和显式路径限制', async (t) => {
  const { store } = setup(t)
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-pick-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const [home, project, root, link, first] = ['state', 'app', 'egri', 'alias', 'initial'].map((p) =>
    join(dir, p),
  )
  for (const p of [home, project, root, first]) mkdirSync(p)
  symlinkSync(project, link)
  for (const p of ['/', dir, root, home]) assert.throws(() => projectPath(p, root, home))
  let choice: string | undefined = link
  const options = localProjects(store, root, home, [first], true, async () => choice)
  const runtime = new Runtime(store, { ...options, files: {} })
  const op = { op: 'chooseProject' }
  assert.throws(() => runtime.request({ ...op, directory: project }))
  await assert.rejects(
    Promise.resolve(
      runtime.request(op, () => {
        throw Error('已撤销')
      }),
    ),
    /已撤销/,
  )
  assert.deepEqual(options.roots, [first])
  const picking = runtime.request(op)
  await assert.rejects(Promise.resolve(runtime.request(op)), /上一次选择/)
  await picking
  await runtime.request(op)
  choice = undefined
  assert.deepEqual(await runtime.request(op), {})
  assert.deepEqual(options.roots, [first, project])
  assert.deepEqual(localProjects(store, root, home, [first], true).roots, [first, project])
  assert.deepEqual(localProjects(store, root, home, [first], false).roots, [first])
})

test('工作台关闭前取消个人助手请求，当前附件长于一万二千字也不截断', async (t) => {
  const { hub, store, owner, bot } = setup(t)
  let stopped = false,
    complete = false
  hub.personal = async (job, signal) => {
    complete = job.prompt.includes('END_OF_FILE')
    await new Promise<void>((done) =>
      signal.addEventListener(
        'abort',
        () => {
          stopped = true
          done()
        },
        { once: true },
      ),
    )
    return { error: '已取消' }
  }
  const created = hub.saveBot(owner, { ...bot, backend: 'personal', users: [] })
  const session = hub.create(owner, { bot: created.id })
  hub.post(session, 'x'.repeat(15360) + 'END_OF_FILE')
  await hub.close()
  assert.ok(complete && stopped)
  assert.equal(store.sessions.get(session.id)?.status, 'failed')
})

test('机器人切换草稿后抑制在途答复，重新启用时也不会通过历史指令发出', async (t) => {
  const { hub, owner, bot, event, sent } = setup(t)
  bot.id = hub.saveBot(owner, bot).id
  await hub.dispatch(event('!bot ' + bot.id))
  await hub.dispatch(event('问题'))
  hub.saveBot(owner, { ...bot, policy: 'draft' })
  hub.saveBot(owner, { ...bot, policy: 'auto' })
  await wait(300)
  assert.deepEqual(sent, [])
  assert.doesNotMatch(String(await hub.dispatch(event('!history'))), /答复/)
})

test('审批请求晚于绑定只提醒一次，换到其他线程不能使用旧审批', async (t) => {
  const { hub, event, runtime, start, sent } = setup(t, async (_file, _prompt, out) => {
    out.native('channel-native')
    await new Promise<void>((done) => out.ask('id', 'Edit', { file: 'demo' }, () => done()))
    return undefined
  })
  const id = start()
  await hub.dispatch(event('!use ' + id))
  runtime.request({ op: 'send', id, text: '开始' })
  runtime.refresh(id)
  await tick()
  const request = runtime.approvals(id)[0].id
  assert.equal(sent.filter((m) => m.text.includes('审批')).length, 1)
  assert.ok(sent.every((m) => !m.text.includes('demo'))) // Legacy DM receives no unsolicited arguments.
  await hub.dispatch(event('!use ' + start()))
  await assert.rejects(hub.dispatch(event('!approve ' + request)), /失效/)
  runtime.request({ op: 'decide', id, request, allow: false })
  await tick()
  assert.deepEqual(runtime.approvals(id), [])
})

test('服务器目录由所有者显式添加，校验真实路径，受限启动和飞书不得自行扩展目录', async (t) => {
  const { store, guest, post } = setup(t)
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'egri-enter-')))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const [home, root, first, project, alias, blocked] = [
    'state',
    'app',
    'first',
    '测试 项目',
    'alias',
    'blocked',
  ].map((name) => join(parent, name))
  for (const p of [home, root, first, project]) mkdirSync(p)
  symlinkSync(project, alias)
  symlinkSync(home, blocked)
  const make = (restore = true, enable = true) =>
    new Runtime(store, {
      ...localProjects(store, root, home, [first], restore, undefined, enable),
      files: { claude: 'test' },
    })
  const runtime = make()
  const add = (directory: string) => ({ op: 'addProject', directory })
  const op = add(project)
  assert.equal((await post('runtime', op, guest)).statusCode, 403)
  assert.equal((await post('runtime', op)).statusCode, 403)
  assert.throws(() => make(false).request(op), /未开放/)
  assert.throws(() => make(true, false).request(op), /未开放/)
  assert.throws(() => runtime.request(op, () => {}, 'feishu'), /未开放/)
  assert.throws(
    () =>
      runtime.request(op, () => {
        throw Error('已撤销')
      }),
    /已撤销/,
  )
  const spawn = { op: 'spawn', agent: 'claude', id: 'local', directory: project }
  assert.throws(() => runtime.request(spawn), /目录不可用/)
  for (const bad of [
    '/',
    '~/',
    '../other',
    'relative',
    'a\npath',
    home,
    root,
    parent,
    blocked,
    join(parent, 'absent'),
  ]) {
    assert.throws(() => runtime.request(add(bad)), bad)
  }
  assert.deepEqual(runtime.index().machines[0].roots, [first])
  assert.deepEqual(runtime.request(add(alias)), { directory: project })
  assert.deepEqual(runtime.request(op), { directory: project })
  assert.deepEqual(runtime.index().machines[0].roots, [first, project])
  assert.deepEqual(make().index().machines[0].roots, [first, project])
  assert.deepEqual(make(false).index().machines[0].roots, [first])
  const { id } = runtime.request(spawn) as { id: string }
  assert.equal(runtime.detail(id).session.directory, project)
  assert.deepEqual(runtime.index().machines[0].removableProjects, [project])
  const remove = { op: 'removeProject', directory: project, confirm: true }
  assert.equal((await post('runtime', remove, guest)).statusCode, 403)
  assert.throws(() => runtime.request({ ...remove, confirm: false }))
  assert.throws(() => runtime.request(remove, () => {}, 'feishu'), /所有者/)
  assert.throws(
    () =>
      runtime.request(remove, () => {
        throw Error('已撤销')
      }),
    /已撤销/,
  )
  assert.throws(() => runtime.request({ ...remove, directory: first }), /启动配置/)
  const terminal = await runtime.terminal(id, () => {})
  assert.throws(() => runtime.request(remove), /终端/)
  terminal.release()
  const setBusy = store.db.prepare(
    "UPDATE runtime_sessions SET json=json_set(json,'$.thinking',json(?)) WHERE id=?",
  )
  setBusy.run('true', id)
  assert.throws(() => runtime.request(remove), /任务和审批/)
  setBusy.run('false', id)
  store.db
    .prepare("INSERT INTO runtime_schedules(id,json) VALUES('test',?)")
    .run(JSON.stringify({ id: 'test', status: 'paused', session: id }))
  assert.throws(() => runtime.request(remove), /定时任务/)
  store.db.prepare("DELETE FROM runtime_schedules WHERE id='test'").run()
  runtime.request({ op: 'rename', id, title: '保留项目会话' })
  assert.deepEqual(runtime.request(remove), { ok: true })
  assert.throws(() => runtime.detail(id), /未注册/)
  assert.throws(() => runtime.request(spawn), /目录不可用/)
  assert.deepEqual(make().index().machines[0].roots, [first])
  assert.deepEqual(runtime.privateTargets().roots, [first])
  assert.equal(
    runtime.index().sessions.some((s) => s.id === id),
    false,
  )
  runtime.request(op)
  assert.equal(runtime.detail(id).session.title, '保留项目会话')
  rmSync(project, { recursive: true })
  assert.deepEqual(runtime.request(remove), { ok: true })
})
