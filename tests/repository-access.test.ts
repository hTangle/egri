import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import type { ReplyView } from '../server/reply-progress.ts'
import type { Bot, Job, Source, SharedRepository } from '../shared.ts'
import { AssistantRetrieval } from '../server/assistant-retrieval.ts'
import { CodeSharing } from '../server/code/sharing.ts'
import { Hub } from '../server/hub.ts'
import { Store, secret, profile, key } from '../server/store.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { appFor } from '../server/app.ts'
import { FeishuInbox } from '../server/feishu-inbox.ts'
import { feishuHistory } from '../server/feishu-history.ts'
import { FeishuOutbox } from '../server/feishu-outbox.ts'
import { remoteProject } from './repository-remote.ts'
import { codeProject } from './code-project.ts'

function setup(t: TestContext, playground?: string) {
  const p = codeProject()
  const store = new Store(':memory:', secret())
  const hub = new Hub(store)
  const owner = profile(store.accounts.get('admin')!)
  hub.saveMember(owner, { ...owner, ids: { feishu: 'me' } })
  const add = (name: string, role: 'member' | 'admin' = 'member') =>
    hub.saveMember(owner, { ...owner, id: '', role, name, ids: { feishu: name } }).id
  const member = add('alice'),
    other = add('bob'),
    admin = add('second', 'admin')
  const jobs: Job[] = []
  hub.personal = async (job) => {
    jobs.push(job)
    if (job.system?.includes('"references"')) {
      const input = JSON.parse(job.prompt)
      const references = (input.sources ?? [input]).map(
        (r: { passages: { id: number }[] }) => r.passages[0].id,
      )
      return { answer: '分析结果', assistantCalls: { egri_sources: { action: 'code', references } } }
    }
    return { answer: '分析结果' }
  }
  const bot: Bot = {
    id: '',
    enabled: true,
    name: '助手',
    backend: 'personal',
    users: [],
    prompt: 'PRIVATE',
    skills: [{ name: 'PRIVATE', content: 'PRIVATE' }],
    rules: [{ platform: 'feishu', chat: 'muted', activity: 'quiet', reply: 'chat' }],
    defaultGroupRule: { activity: 'mention', reply: 'thread', groupContext: true, memory: true },
  }
  bot.id = hub.saveBot(owner, bot).id
  hub.platformBots.feishu = bot.id
  const roots = [p.directory]
  const runtime = new Runtime(store, { roots, playground, files: { claude: 'test' } })
  const app = appFor(hub, { runtime })
  t.after(async () => {
    await app.close()
    store.db.close()
    p.dispose()
  })
  const cookies = (id: string) => ({ egri_native: store.ticket(id) })
  const state = (id: string) => app.inject({ url: '/api/state', cookies: cookies(id) })
  const repo: SharedRepository = {
    directory: p.directory,
    name: 'billing',
    commit: p.sha,
    visible: true,
    members: [],
    groups: [],
  }
  const save = (
    repositories: SharedRepository[],
    id = 'admin',
    revision = store.repositoryAccess.get(bot.id)?.revision ?? '',
    defaultVisible?: boolean,
  ) =>
    app.inject({
      method: 'POST',
      url: '/api/bot',
      cookies: cookies(id),
      payload: {
        ...bot,
        previousRules: bot.rules,
        previousDefaultGroupRule: bot.defaultGroupRule,
        repositoryEdit: { epoch: hub.sharing!.snapshot().epoch, revision, repositories, defaultVisible },
      },
    })
  const event = (text: string, patch: Partial<Source> = {}): Source => ({
    id: key(),
    sender: 'alice',
    platform: 'feishu',
    text,
    chat: 'private',
    group: false,
    mention: false,
    ...patch,
  })
  const ask = (text: string, patch?: Partial<Source>) => hub.dispatch(event(text, patch))
  return {
    p,
    store,
    hub,
    owner,
    member,
    other,
    admin,
    jobs,
    bot,
    save,
    state,
    repo,
    event,
    ask,
    roots,
    runtime,
    info: (payload: object, user = 'admin') =>
      app.inject({
        method: 'POST',
        url: '/api/code',
        cookies: cookies(user),
        payload: { directory: p.directory, ...payload },
      }),
    add,
  }
}
const query = '!代码 billing lookupInvoice 返回什么'
const group = { group: true, chat: 'team', sender: 'guest', mention: true }

async function followUps(t: TestContext) {
  const f = setup(t)
  const { hub, save, roots, p, event } = f
  const parent = dirname(p.directory)
  const names = ['billing', 'shipping', 'finance', 'receipts', 'support', 'catalog']
  for (const name of names) {
    const root = join(parent, name)
    p.git('clone', '-q', '--local', p.directory, root)
    p.git('-C', root, 'update-ref', 'refs/remotes/origin/v1.2.3', p.sha)
    p.git('-C', root, 'commit', '--allow-empty', '-qm', 'next')
    p.git('-C', root, 'update-ref', 'refs/remotes/origin/v1.2.4', 'HEAD')
  }
  roots[0] = parent
  assert.equal((await save([], 'admin', '', true)).statusCode, 200)
  const sent: string[] = []
  const prompts: {
    repository?: string
    previousQuestion?: string
    question: string
    commit?: string
    sources?: unknown[]
    repositories?: { name: string }[]
    history?: { speaker: string; text: string }[]
    memory?: { title: string; summary: string; linked?: boolean }[]
  }[] = []
  const plan: string[] = []
  hub.readGroup = async () => []
  hub.send = async (_, text, _id, reply) => {
    sent.push(text)
    reply?.onSent?.('card-' + sent.length)
  }
  hub.personal = async (job) => {
    const input = JSON.parse(job.prompt)
    prompts.push(input)
    const repository = job.group && plan.shift()
    if (repository) {
      const response = await job.nativeSkills!.repository!.action.call({
        targets: [{ repository, version: '1.2.3' }],
        query: 'lookupInvoice',
        topic: repository + ' 查询',
      })
      const [found] = JSON.parse(response)
      return {
        answer: '已核对实现。',
        assistantCalls: { egri_sources: { action: 'code', references: [found.passages[0].id] } },
      }
    }
    if (!input.passages) return { answer: '哪个业务模块出现了这个现象？' }
    return {
      answer: '已核对实现。',
      assistantCalls: { egri_sources: { action: 'code', references: [input.passages[0].id] } },
    }
  }
  const send = async (text: string, fields: Partial<Source> = group) => {
    await hub.inbound(event(text, fields))
    while (hub.groups.busy) await tick()
    return sent.at(-1)
  }
  return { ...f, sent, prompts, send, plan }
}

test('私聊追问仍限定为原提问人和会话，显式版本和仓库优先', async (t) => {
  const { send, prompts, p } = await followUps(t)
  const q = 'billing 1.2.3 的 lookupInvoice 函数怎么实现的？'
  await send(q, {})
  await send('那它为什么返回这个值？', {})
  await send('那 1.2.4 呢？', {})
  await send('shipping 的 lookupInvoice 函数呢？', {})
  assert.equal(prompts.length, 4)
  assert.equal(prompts[1].previousQuestion, q)
  assert.equal(prompts[1].repository, 'billing')
  assert.equal(prompts[1].commit, p.sha)
  assert.equal(prompts[2].repository, 'billing')
  assert.notEqual(prompts[2].commit, p.sha)
  assert.equal(prompts[3].repository, 'shipping')
  assert.equal(prompts[3].previousQuestion, undefined)
  assert.match((await send('那 absent 仓库的 lookupInvoice 函数呢？', {}))!, /未读取源码/)
  assert.equal(prompts.length, 4)
})

test('群内不同成员可接续已核实的多个议题，选仓由本轮工具决定，不自动读上一个仓库', async (t) => {
  const { send, prompts, plan, store, bot, p, hub, runtime } = await followUps(t)
  hub.outbox = new FeishuOutbox(
    store,
    () => 'group-test',
    () => true,
  )
  plan.push('billing', 'shipping')
  assert.match(
    (await send('看看发票接口', { ...group, id: 'first', sender: 'alice' }))!,
    /参考文件.*billing/,
  )
  await send('看看配送费')
  store.db.exec('UPDATE group_memory SET updated=updated-7200000')
  await hub.sharing!.close()
  hub.sharing = new CodeSharing(hub, runtime)
  await send('之前那个逻辑再说说', { ...group, sender: 'someone' })
  assert.equal(prompts.length, 3)
  const latest = prompts.at(-1)!
  assert.equal(latest.memory?.length, 2)
  assert.match(JSON.stringify(latest.memory), /billing.*1\.2\.3.*src\/invoice.ts/)
  assert.match(JSON.stringify(latest.memory), /shipping/)
  assert.doesNotMatch(
    JSON.stringify(latest),
    new RegExp(p.marker + '|WORKTREE|previousQuestion|passages|stamp'),
  )
  assert.equal(store.notebook.list(bot.id).length, 2)
  assert.doesNotMatch(JSON.stringify(store.notebook.list(bot.id)), /stamp|replies|first|仓库原文/)
  plan.push('billing')
  await send('第一个再核实一下', { ...group, sender: 'two' })
  for (const change of [{ parent: 'card-1' }, { root: 'first', threadId: 'discussion' }]) {
    await send('还有吗？', { ...group, ...change, sender: 'someone' })
    const recalled = prompts.at(-1)!.memory!
    assert.equal(recalled.length, 1)
    assert.equal(recalled[0].linked, true)
    assert.match(recalled[0].summary, /billing/)
  }
  for (const change of [{ chat: 'other' }, { threadId: 'other' }, { parent: 'unknown' }]) {
    await send('再确认一下', { ...group, ...change })
    assert.deepEqual(prompts.at(-1)!.memory, [])
  }
  await send('lookupInvoice 返回什么？', {})
  assert.equal(prompts.at(-1)?.previousQuestion, undefined)
  assert.equal(prompts.at(-1)?.memory, undefined)
})

test('话题互不串用，同群可删除检索记忆，撤权后不可从旧线索访问，更改开关生效', async (t) => {
  const { send, prompts, plan, repo, save, bot, hub, store, owner } = await followUps(t)
  const thread = { ...group, threadId: 'invoice' }
  plan.push('billing')
  await send('查下这个', thread)
  await send('谁知道原因？', { ...thread, sender: 'two' })
  assert.match(JSON.stringify(prompts.at(-1)?.memory), /billing/)
  await send('谁知道原因？')
  assert.deepEqual(prompts.at(-1)!.memory, [])
  const note = store.notebook.list(bot.id)[0]
  store.notebook.delete(bot.id, note.id)
  await send('谁知道原因？', thread)
  assert.deepEqual(prompts.at(-1)!.memory, [])
  plan.push('billing')
  await send('发票接口怎么了？')
  assert.equal((await save([{ ...repo, visible: false }], 'admin', undefined, true)).statusCode, 200)
  await send('它是怎么回事？')
  assert.deepEqual(prompts.at(-1)!.memory, [])
  assert.equal(
    prompts.at(-1)!.repositories?.some((r) => r.name === 'billing'),
    false,
  )
  hub.saveBot(owner, { ...bot, defaultGroupRule: { ...bot.defaultGroupRule!, groupContext: false } })
  let reads = 0
  hub.readGroup = async () => {
    reads++
    return []
  }
  plan.push('shipping')
  await send('看一下费用部分')
  await send('继续')
  assert.equal(reads, 0)
  assert.deepEqual(prompts.at(-1)!.memory, [])
})

test('群问答读取不同成员早于半小时的同范围发言，尊重话题边界，不预选仓库', async (t) => {
  const { send, prompts, hub } = await followUps(t)
  const now = Date.now()
  const q = 'billing 1.2.3 的 lookupInvoice 函数怎么实现的？'
  const item = (id: string, sender: string, text: string, age = 2000) => ({
    chat_id: group.chat,
    message_id: id,
    msg_type: 'text',
    body: { content: JSON.stringify({ text }) },
    sender: { sender_type: 'user', id_type: 'open_id', id: sender },
    create_time: String(now - age),
  })
  hub.readGroup = feishuHistory(
    {
      async list() {
        return {
          data: {
            items: [
              item('other', 'other', 'support 的 lookupInvoice 怎么实现？'),
              item('retry', group.sender, '@成员 那这个函数呢？', 1000),
              { ...item('thread', group.sender, 'shipping 代码'), thread_id: 'unrelated' },
              item('prior', group.sender, q),
              item('old', group.sender, 'catalog 代码', 3600000),
            ],
          },
        }
      },
    },
    new AbortController().signal,
  )
  await send('这个函数的返回值怎么来的？')
  const history = JSON.stringify(prompts[0].history)
  assert.ok(history.includes(q))
  assert.match(history, /support/)
  assert.match(history, /catalog/)
  assert.doesNotMatch(history, /shipping/)
  assert.equal(prompts[0].repository, undefined)
  hub.readGroup = async () => []
  const response = await send('这个函数的返回值怎么来的？', { ...group, chat: 'elsewhere' })
  assert.equal(response, '哪个业务模块出现了这个现象？')
  assert.equal(prompts.at(-1)?.previousQuestion, undefined)
  assert.deepEqual(prompts.at(-1)?.memory, [])
})

test('群检索只允许当前目录和版本，跨多次读取编号唯一，模型只能引用本轮结果', async (t) => {
  const { hub, save, event, repo, p, roots } = setup(t)
  const second = codeProject()
  roots.push(second.directory)
  t.after(() => second.dispose())
  const allowed = { ...repo, pinnedFrom: 'origin/v1.2.3' }
  p.git('update-ref', 'refs/remotes/origin/v1.2.3', p.sha)
  const both = [allowed, { ...repo, name: 'payments', directory: second.directory, commit: second.sha }]
  assert.equal((await save(both)).statusCode, 200)
  const turn = (patch: Partial<Source>) =>
    hub.sharing!.groupTools(event('进度如何', patch), () => true, new AbortController().signal)
  for (const patch of [{}, { ...group, mention: false }, { ...group, chat: 'muted' }])
    assert.equal(await turn(patch), undefined)
  const search = (await turn(group))!
  const read = (repository: string, version?: string) =>
    search.action.call({ targets: [{ repository, version }], query: 'lookupInvoice' })
  assert.match(await read('outside'), /未查询/)
  assert.match(await read('billing', '9.0.1'), /无法核对/)
  const first = JSON.parse(await read('billing', '1.2.3'))[0]
  const next = JSON.parse(await read('payments'))[0]
  assert.ok(JSON.stringify(first).includes(p.marker))
  assert.ok(!JSON.stringify(first).includes('WORKTREE'))
  assert.ok(JSON.stringify(next).includes(second.marker))
  const ids = [first.passages[0].id, next.passages[0].id]
  assert.notEqual(ids[0], ids[1])
  assert.equal(search.references({ egri_sources: { action: 'code', references: ids } })?.length, 2)
  assert.equal(search.references({ egri_sources: { action: 'code', references: [1000] } }), undefined)
  assert.equal((await save([{ ...allowed, visible: false }])).statusCode, 200)
  assert.equal(search.valid(), false)
  await assert.rejects(read('billing'))
  assert.equal(await turn(group), undefined)
})

test('授权变化或成员被排除时，检索中的旧资料不写入群记忆或外发队列', async (t) => {
  const { hub, save, repo, event, member, store, bot } = setup(t)
  assert.equal((await save([repo])).statusCode, 200)
  const sent: string[] = []
  hub.send = async (_, text) => {
    sent.push(text)
  }
  let completed = false
  hub.personal = async (job) => {
    const tool = job.nativeSkills!.repository!
    await tool.action.call({ targets: [{ repository: 'billing' }], query: 'lookupInvoice' })
    const changed = await save([{ ...repo, members: [member] }])
    completed = changed.statusCode === 200 && !tool.valid()
    return {
      answer: 'stale material',
      assistantCalls: { egri_sources: { action: 'code', references: [1] } },
    }
  }
  await hub.inbound(event('这个能说明什么？', { ...group, sender: 'alice' }))
  while (hub.groups.busy) await tick()
  assert.ok(completed)
  assert.deepEqual(sent, [])
  assert.deepEqual(store.notebook.list(bot.id), [])
})

test('群代码分析在原请求中选择话题，私聊仍用原协议，保留代码依据', async (t) => {
  const { hub, bot, owner, repo, save, jobs, event, ask } = setup(t)
  assert.equal((await save([repo])).statusCode, 200)
  hub.saveBot(owner, { ...bot, defaultGroupRule: { ...bot.defaultGroupRule!, reply: 'auto' } })
  hub.personal = async (job) => {
    assert.equal(job.idleOnly, true)
    assert.equal(job.timing?.idleMinutes, 30)
    jobs.push(job)
    return {
      answer: job.group ? '排查入口\n\n```ts\n' + '    lookupInvoice()\n'.repeat(120) + '```' : '私聊答复',
      assistantCalls: job.group ? { egri_reply: { replyMode: 'thread' } } : undefined,
    }
  }
  const replies: string[] = []
  hub.send = async (link, text, _uuid, reply) => {
    assert.equal(reply?.markdown, true)
    assert.equal(link.thread, 'original')
    assert.equal(link.chat, group.chat)
    replies.push(text)
  }
  await hub.inbound(event(query, { ...group, id: 'original' }))
  assert.equal(jobs.length, 1)
  assert.match(jobs[0].system!, /replyMode/)
  assert.match(replies[0], /排查入口/)
  assert.match(replies[0], /```ts\n    lookupInvoice\(\)[\s\S]*\n```\n\n…（代码答复已节选）\n\n参考文件/)
  assert.doesNotMatch(replies[0], /replyMode|original/)
  assert.match((await ask(query))!, /私聊答复/)
  assert.equal(jobs.length, 2)
  assert.doesNotMatch(jobs[1].system!, /replyMode/)
})

test('仓库默认私有，只有所有者能发布指定的 Git 提交，不能伪造版本、项目或覆盖新授权', async (t) => {
  const { p, admin, member, save, state, repo, ask, jobs } = setup(t)
  assert.doesNotMatch((await ask('!代码'))!, /billing/)
  assert.doesNotMatch((await ask(query, group))!, /billing/)
  for (const user of [admin, member]) {
    assert.equal((await save([repo], user)).statusCode, 403)
    assert.equal((await state(user)).json().repositoryAccess, undefined)
  }
  assert.equal((await save([{ ...repo, directory: join(p.directory, 'src') }])).statusCode, 403)
  assert.equal((await save([{ ...repo, commit: 'a'.repeat(40) }])).statusCode, 409)
  assert.equal((await save([repo, repo])).statusCode, 400)
  assert.equal((await save([repo])).statusCode, 200)
  assert.equal((await save([], 'admin', '')).statusCode, 409)
  assert.ok(!(await state(member)).body.includes(p.directory))
  assert.deepEqual((await state('admin')).json().repositoryAccess.rules[0].repositories, [repo])
  assert.match((await ask('!代码'))!, /billing/)
  assert.equal(jobs.length, 0)
})

test('默认可见覆盖新增绑定和新启用群，排除成员和群，禁止未绑定私聊、静默群和编程话题', async (t) => {
  const { save, repo, other, ask, jobs, p, add, store, hub, event } = setup(t)
  assert.equal((await save([{ ...repo, members: [other], groups: ['secret'] }])).statusCode, 200)
  add('later')
  assert.match((await ask('!代码', { sender: 'later' }))!, /billing/)
  for (const patch of [
    { sender: 'guest' },
    { sender: 'bob' },
    { ...group, sender: 'bob' },
    { ...group, chat: 'secret' },
    { ...group, chat: 'muted' },
    { ...group, mention: false },
    { root: 'om_private' },
  ]) {
    assert.doesNotMatch((await ask('!代码', patch)) ?? '', /billing/)
    assert.doesNotMatch((await ask(query, patch)) ?? '', /billing|分析结果/)
  }
  assert.equal(jobs.length, 0)
  const question = event(query)
  assert.match((await hub.dispatch(question))!, /分析结果.*|src\/invoice.ts/)
  await hub.dispatch(question)
  assert.equal(jobs.length, 1)
  assert.ok(jobs[0].prompt.includes(p.marker))
  assert.doesNotMatch(JSON.stringify(jobs[0]), /WORKTREE|STAGED|PRIVATE/)
  assert.deepEqual(
    JSON.parse(jobs[0].prompt)
      .passages.map((p: { path: string }) => p.path)
      .sort(),
    ['other.ts', p.path],
  )
  assert.equal(jobs[0].project, undefined)
  assert.equal(jobs[0].resume, undefined)
  const sent: string[] = []
  hub.send = async (link, text) => {
    assert.equal(link.chat, 'team')
    assert.equal(link.thread, 'topic')
    sent.push(text)
  }
  await hub.inbound(event(query, { ...group, root: 'topic' }))
  assert.match(sent[0], /src\/invoice.ts:1/)
  assert.equal(jobs.length, 2)
  assert.equal(store.sessions.all().length, 0)
  assert.equal(store.groupRequests.all().length, 0)
})

test('默认不可见时单人私聊与整群授权互不继承，切换应用清除授权', async (t) => {
  const { hub, bot, repo, save, member, ask, roots, store } = setup(t)
  assert.equal(
    (await save([{ ...repo, visible: false, members: [member], groups: ['team'] }])).statusCode,
    200,
  )
  assert.match((await ask('!代码'))!, /billing/)
  assert.match((await ask('!代码', group))!, /billing/)
  assert.doesNotMatch((await ask('!代码', { ...group, sender: 'alice', chat: 'elsewhere' }))!, /billing/)
  assert.doesNotMatch((await ask('!代码', { sender: 'bob' }))!, /billing/)
  roots.length = 0
  assert.doesNotMatch((await ask('!代码'))!, /billing/)
  hub.changePlatform('feishu', bot.id, true)
  assert.equal(store.repositoryAccess.all().length, 0)
})

test('只查选定提交的普通源码，过滤隐藏文件、符号链接和疑似凭据，无匹配时不调用模型', async (t) => {
  const { p, save, repo, ask, jobs } = setup(t)
  p.put('config.ts', "const password = 'PRIVATE-lookupInvoice'")
  p.put('.excluded.ts', 'lookupInvoice PRIVATE')
  symlinkSync('config.ts', join(p.directory, 'link.ts'))
  const commit = p.commit()
  assert.equal((await save([{ ...repo, commit }])).statusCode, 200)
  p.put(p.path, p.source('NEW-COMMIT'))
  p.commit()
  assert.match((await ask('!代码 billing totallyUnknown123'))!, /没有找到/)
  assert.equal(jobs.length, 0)
  await ask(query)
  assert.ok(jobs[0].prompt.includes('WORKTREE'))
  assert.doesNotMatch(jobs[0].prompt, /PRIVATE|NEW-COMMIT|config.ts|link.ts|excluded/)
})

test('模型运行中撤销仓库后，迟到答复不得发到飞书', async (t) => {
  const { hub, repo, save, event } = setup(t)
  await save([repo])
  let start!: () => void, finish!: () => void
  const started = new Promise<void>((resolve) => {
    start = resolve
  })
  const finished = new Promise<void>((resolve) => {
    finish = resolve
  })
  const views: ReplyView[] = []
  hub.progressPort = () => ({
    signal: new AbortController().signal,
    render: async (view) => {
      views.push(view)
    },
  })
  hub.personal = async (job) => {
    start()
    await finished
    job.onText?.('权限已失效。')
    await tick()
    return { answer: '不能发送' }
  }
  const sent: string[] = []
  hub.send = async (_, text) => {
    sent.push(text)
  }
  const pending = hub.inbound(event(query, group))
  try {
    await started
    assert.equal((await save([])).statusCode, 200)
  } finally {
    finish()
  }
  await pending
  assert.deepEqual(sent, [])
  assert.doesNotMatch(JSON.stringify(views), /权限已失效|不能发送/)
})

test('自然语言按授权范围选择仓库，普通对话、写申请、开发话题与未被提及的群不查代码', async (t) => {
  const { hub, save, repo, roots, ask, event, jobs, p, member } = setup(t)
  const extra = codeProject()
  t.after(() => extra.dispose())
  roots.push(extra.directory)
  const other = {
    ...repo,
    directory: extra.directory,
    commit: extra.sha,
    name: 'payments',
    description: '支付 payment',
  }
  const billing = { ...repo, description: '发票 invoice' }
  await save([billing, { ...other, members: [member], groups: ['team'] }])
  for (const text of [
    '你好',
    '!write 修改发票接口',
    '请记住发票接口的地址',
    '今天周几？',
    '帮我修改发票接口',
  ]) {
    assert.equal(hub.sharing?.natural(event(text)), undefined)
  }
  const text = '发票查询接口在哪里实现？'
  assert.equal(hub.sharing?.natural(event(text, { root: 'topic' })), undefined)
  assert.equal(hub.sharing?.natural(event(text, { ...group, mention: false })), undefined)
  assert.equal(hub.sharing?.natural(event(text, { ...group, chat: 'muted' })), undefined)
  const list = await ask('我能查哪些仓库？')
  assert.match(list!, /billing/)
  assert.doesNotMatch(list!, /payments/)
  assert.doesNotMatch((await ask('请分析 payments 仓库的 lookupInvoice 函数'))!, /billing|payments/)
  assert.equal(jobs.length, 0)
  for (const patch of [{}, group]) {
    assert.match((await ask(text, patch))!, /billing/)
    assert.ok(jobs.at(-1)!.prompt.includes(p.marker))
    assert.ok(!jobs.at(-1)!.prompt.includes(extra.marker))
  }
  await save([billing, other])
  assert.match((await ask('为什么 billing 仓库的 lookupInvoice 要返回这个值？'))!, /billing/)
  assert.equal(JSON.parse(jobs.at(-1)!.prompt).repository, 'billing')
  assert.match((await ask('发票查询接口是怎么实现的？'))!, /billing/)
  assert.ok(!jobs.at(-1)!.prompt.includes(extra.marker))
  assert.equal(JSON.parse(jobs.at(-1)!.prompt).repository, 'billing')
  const reply = await ask('请对比 billing 和 payments 的 lookupInvoice 实现')
  assert.match(reply!, /billing.*payments/)
  assert.equal(jobs.length, 5)
  const sources = JSON.parse(jobs.at(-1)!.prompt).sources
  assert.equal(sources.length, 2)
  assert.ok(sources[0].passages.length + sources[1].passages.length <= 5)
})

test('本地分支按每次提问解析，分支移动不改授权，不跟随当前工作区或已删除分支', async (t) => {
  const { p, save, repo, ask, jobs, info } = setup(t)
  p.git('branch', 'team/main')
  const options = (await info({ action: 'shareInfo' })).json()
  assert.ok(options.branches.some((b: { name: string }) => b.name === 'team/main'))
  for (const branch of ['HEAD~1', '*', 'team/main:other.ts', 'refs/heads/team/main', 'missing'])
    assert.notEqual((await save([{ ...repo, branch }])).statusCode, 200)
  assert.equal((await save([{ ...repo, branch: 'team/main' }])).statusCode, 200)
  const askCode = () => ask('lookupInvoice 返回什么？')
  p.put(p.path, p.source('LATEST'))
  const sha = p.commit()
  await askCode()
  assert.ok(jobs[0].prompt.includes(p.marker))
  p.git('branch', '-f', 'team/main', sha)
  p.put(p.path, p.source('LOCAL'))
  p.commit()
  assert.ok((await askCode())?.includes(sha.slice(0, 8)))
  assert.match(jobs[1].prompt, /LATEST/)
  assert.doesNotMatch(jobs[1].prompt, /LOCAL/)
  p.git('branch', '-D', 'team/main')
  assert.match((await askCode())!, /不可用/)
  assert.equal(jobs.length, 2)
})

test('仅按授权按需获取远端分支，不写 FETCH_HEAD、用户分支、暂存区和工作区，地址变化后关闭', async (t) => {
  const { p, save, repo, ask, jobs, info, member } = setup(t)
  const remote = await remoteProject(p)
  t.after(remote.dispose)
  const refs = () => p.git('show-ref').toString()
  const diff = () => p.git('status', '--porcelain').toString()
  const before = [refs(), diff()]
  const options = (await info({ action: 'shareInfo' })).json()
  assert.equal(options.remotes.length, 1)
  const origin = options.remotes[0]
  assert.ok(!JSON.stringify(options).includes(remote.url))
  const list = { action: 'remoteHeads', remote: origin }
  assert.equal((await info(list, member)).statusCode, 403)
  assert.equal(remote.requests(), 0)
  const branch = 'release/stable'
  assert.ok((await info(list)).json().some((r: { name: string }) => r.name === branch))
  assert.equal((await save([{ ...repo, remote: origin, branch, members: [member] }])).statusCode, 200)
  const requests = remote.requests()
  const question = '请分析 lookupInvoice 的返回值'
  await ask(question)
  await ask('可以查哪些仓库？', group)
  assert.equal(remote.requests(), requests)
  remote.remote.put(p.path, p.source('REMOTE-2'))
  const sha = remote.remote.commit()
  remote.publish(sha)
  const reply = await ask(question, group)
  assert.ok(reply?.includes(sha.slice(0, 8)), reply)
  assert.match(jobs[0].prompt, /REMOTE-2/)
  assert.doesNotMatch(jobs[0].prompt, /WORKTREE|STAGED|127\.0\.0\.1/)
  assert.deepEqual([refs(), diff()], before)
  assert.equal(p.git('rev-parse', '--verify', '--quiet', 'HEAD').toString().trim(), p.sha)
  assert.equal(existsSync(join(p.directory, '.git', 'FETCH_HEAD')), false)
  remote.remote.git('branch', '-D', branch)
  remote.remote.git('update-server-info')
  assert.match((await ask(question, group))!, /不可用/)
  const count = remote.requests()
  p.git('remote', 'set-url', 'origin', remote.url + 'changed')
  assert.match((await ask(question, group))!, /不可用/)
  assert.equal(remote.requests(), count)
  assert.equal(jobs.length, 1)
})

test('已建立的本人私聊经收件箱去重，检索不写进私聊记忆', async (t) => {
  const { hub, store, bot, repo, event, save, jobs } = setup(t)
  await save([repo])
  const session = hub.create(store.accounts.get('admin')!, { bot: bot.id })
  session.inbox = 'feishu'
  hub.bind(session, { platform: 'feishu', chat: 'private' })
  hub.outbox = new FeishuOutbox(
    store,
    () => 'test',
    () => true,
  )
  const inbox = new FeishuInbox(hub)
  t.after(() => inbox.offline())
  const sent: string[] = []
  hub.send = async (_, text) => {
    sent.push(text)
  }
  inbox.online()
  const q = event('lookupInvoice 怎么实现？', { sender: 'me' })
  assert.ok(inbox.receive(q))
  assert.ok(inbox.receive(q))
  await t.waitFor(() => assert.equal(sent.length, 1), { timeout: 3000 })
  assert.match(sent[0], /billing/)
  assert.equal(jobs.length, 1)
  assert.equal(store.history(session.id).length, 0)
})

test('已登记的父目录可选单个真实子仓库，不沿符号链接、不放开父目录或开发权限', async (t) => {
  const { p, info, roots, repo, save, ask, member } = setup(t)
  const parent = dirname(p.directory)
  roots[0] = parent
  const link = join(parent, 'alias')
  symlinkSync(p.directory, link)
  const options = (directory: string, user = 'admin') => info({ action: 'shareInfo', directory }, user)
  assert.deepEqual((await options(parent)).json().children, [p.directory])
  assert.equal((await options(parent, member)).statusCode, 403)
  assert.equal((await options(link)).statusCode, 403)
  assert.equal((await options(join(p.directory, 'src'))).statusCode, 403)
  assert.equal((await save([{ ...repo, directory: link }])).statusCode, 403)
  assert.notEqual((await save([{ ...repo, directory: parent }])).statusCode, 200)
  const branch = (await options(p.directory)).json().current
  assert.ok(branch)
  assert.equal((await save([{ ...repo, branch }])).statusCode, 200)
  assert.match((await ask('lookupInvoice 返回什么？'))!, /billing/)
  assert.deepEqual(roots, [parent])
  roots.length = 0
  assert.doesNotMatch((await ask('我能查哪些仓库？'))!, /billing/)
})

test('已登记的 Git 仓库可单独授权一级子仓库，不递归发现或继承权限', async (t) => {
  const { p, info, roots, repo, save, ask, jobs } = setup(t)
  const parent = dirname(p.directory)
  roots[0] = parent
  mkdirSync(join(parent, '.git'))
  const workspace = (await info({ action: 'shareInfo', directory: parent })).json()
  assert.equal(workspace.rootUnavailable, true)
  assert.equal(workspace.commit, '')
  assert.deepEqual(workspace.children, [p.directory])
  assert.equal((await save([{ ...repo, directory: parent }])).statusCode, 409)
  p.git('init', '-q', parent)
  p.git('-C', parent, 'commit', '--allow-empty', '-qm', 'parent')
  const nested = join(p.directory, 'nested')
  p.git('init', '-q', nested)
  symlinkSync(p.directory, join(parent, 'alias'))
  const options = (directory: string) => info({ action: 'shareInfo', directory })
  const catalog = (await options(parent)).json()
  assert.ok(catalog.commit)
  assert.deepEqual(catalog.children, [p.directory])
  assert.equal((await options(p.directory)).json().children, undefined)
  assert.equal((await options(nested)).statusCode, 403)
  assert.equal((await options(join(parent, 'alias'))).statusCode, 403)
  const pinnedFrom = 'origin/v1.2.3'
  p.git('update-ref', 'refs/remotes/' + pinnedFrom, p.sha)
  const rule = { ...repo, name: 'sample-service', pinnedFrom, visible: false, groups: ['team'] }
  assert.equal((await save([rule])).statusCode, 200)
  const question = '1.2.3 sample-service 的 lookupInvoice 返回什么？'
  assert.ok((await ask(question, group))?.includes(p.sha.slice(0, 8)))
  assert.match((await ask(question))!, /未读取源码/)
  assert.match((await ask(question, { ...group, chat: 'other' }))!, /未读取源码/)
  assert.deepEqual(roots, [parent])
  roots.length = 0
  assert.doesNotMatch((await ask(question, group))!, new RegExp(p.sha.slice(0, 8)))
  assert.equal(jobs.length, 1)
})

test('默认共享保留正常源码，凭据文件及本地排除的仓库不进入模型', async (t) => {
  const { p, save, ask, jobs, store } = setup(t)
  const marker = 'npm' + '_' + 'abcdeF012'.repeat(4)
  p.put('other.ts', p.source(marker))
  p.commit()
  assert.equal((await save([], 'admin', '', true)).statusCode, 200)
  await ask('账单项目 lookupInvoice 怎么实现？', group)
  assert.equal(jobs.length, 1)
  assert.match(jobs[0].prompt, /WORKTREE/)
  assert.ok(!jobs[0].prompt.includes(marker))
  p.put('.egri-private', '')
  assert.doesNotMatch((await ask('我能查哪些仓库？', group)) ?? '', /账单项目/)
  await ask('账单项目 lookupInvoice 怎么实现？', group)
  assert.equal(jobs.length, 1)
  const events = store.db.prepare('SELECT * FROM assistant_audit').all()
  assert.ok(events.some((e) => e.decision === 'filtered'))
  assert.ok(events.some((e) => e.decision === 'scope'))
  assert.ok(!JSON.stringify(events).includes(p.directory))
})

test('默认开放只覆盖可问答的群和绑定成员，继承新增仓库，单仓拒绝、撤销和切换应用优先', async (t) => {
  const playground = codeProject()
  t.after(playground.dispose)
  const { p, roots, save, ask, jobs, store, bot, hub, member, repo } = setup(t, playground.directory)
  const parent = dirname(p.directory)
  roots.splice(0, 1, playground.directory, parent, p.directory)
  mkdirSync(join(parent, '.git'))
  symlinkSync(p.directory, join(parent, 'alias'))
  p.git('init', '-q', join(p.directory, 'src', 'deep'))
  const list = '我能查哪些仓库？'
  assert.doesNotMatch((await ask(list, group))!, /账单项目/)
  assert.equal((await save([], member, '', true)).statusCode, 403)
  assert.equal((await save([], 'admin', '', true)).statusCode, 200)
  assert.equal((await save([])).statusCode, 409)
  for (const patch of [group, { ...group, chat: 'added' }, { sender: 'bob' }]) {
    const result = (await ask(list, patch))!
    assert.equal(result.match(/账单项目/g)?.length, 1)
    assert.doesNotMatch(result, /alias|deep/)
  }
  for (const patch of [
    { sender: 'guest' },
    { ...group, chat: 'muted' },
    { root: 'topic' },
    { ...group, mention: false },
  ])
    assert.doesNotMatch((await ask('!代码', patch)) ?? '', /账单项目/)
  assert.equal(jobs.length, 0)
  const result = await ask('账单项目 lookupInvoice 怎么实现？', group)
  assert.ok(result?.includes(p.sha.slice(0, 8)))
  assert.match(jobs[0].prompt, new RegExp(p.marker))
  assert.doesNotMatch(jobs[0].prompt, /WORKTREE|STAGED|PRIVATE/)
  const other = join(parent, 'new-service')
  p.git('clone', '-q', '--local', p.directory, other)
  assert.match((await ask(list, group))!, /new-service/)
  const deny = { ...repo, visible: false }
  assert.equal((await save([deny], 'admin', undefined, true)).statusCode, 200)
  assert.doesNotMatch((await ask(list, group))!, /账单项目|billing/)
  assert.doesNotMatch((await ask(list))!, /账单项目|billing/)
  assert.equal((await save([{ ...deny, groups: ['team'] }], 'admin', undefined, true)).statusCode, 200)
  assert.match((await ask(list, group))!, /billing/)
  assert.doesNotMatch((await ask(list))!, /billing|账单项目/)
  assert.equal((await save([deny], 'admin', undefined, false)).statusCode, 200)
  assert.doesNotMatch((await ask(list, group))!, /new-service|账单项目|billing/)
  assert.equal((await save([deny], 'admin', undefined, true)).statusCode, 200)
  assert.doesNotMatch((await ask(list, group))!, /账单项目|billing/)
  hub.changePlatform('feishu', bot.id, true)
  assert.equal(store.repositoryAccess.all().length, 0)
  assert.equal(jobs.length, 1)
})

test('默认开放按指定本地版本查询，版本不明不退回 HEAD，运行中撤权拦截答复', async (t) => {
  const { p, roots, save, ask, hub, jobs } = setup(t)
  const parent = dirname(p.directory)
  const directory = join(parent, 'sample-service')
  p.git('clone', '-q', '--local', p.directory, directory)
  p.git('-C', directory, 'update-ref', 'refs/remotes/origin/v1.2.3', p.sha)
  p.git('-C', directory, 'commit', '--allow-empty', '-qm', 'next')
  roots[0] = directory
  await save([], 'admin', '', true)
  const q = '1.2.3 sample-service的 lookupInvoice 是怎么实现的？'
  assert.ok((await ask(q, group))?.includes(p.sha.slice(0, 8)))
  assert.match((await ask(q.replace('1.2.3', '1.3.0'), group))!, /无法核对/)
  p.git('-C', directory, 'update-ref', 'refs/remotes/other/v1.2.3', 'HEAD')
  assert.match((await ask(q, group))!, /无法核对/)
  assert.equal(jobs.length, 1)
  let revoked = false
  hub.personal = async () => {
    assert.equal((await save([], 'admin', undefined, false)).statusCode, 200)
    revoked = true
    return { answer: '迟到的答复' }
  }
  assert.equal(await ask('!代码 sample-service lookupInvoice 的实现', group), undefined)
  assert.equal(revoked, true)
})

test('本地尚无提交时也能单独选择真实远端分支', async (t) => {
  const { p, roots, repo, info, save, ask, jobs } = setup(t)
  const remote = await remoteProject(p)
  t.after(remote.dispose)
  const directory = join(dirname(p.directory), 'empty')
  p.git('init', '-q', directory)
  p.git('-C', directory, 'remote', 'add', 'origin', remote.url)
  roots.push(directory)
  const options = (await info({ action: 'shareInfo', directory })).json()
  assert.equal(options.commit, '')
  assert.equal(options.remotes.length, 1)
  const access = {
    ...repo,
    directory,
    remote: options.remotes[0],
    branch: 'release/stable',
    commit: remote.remote.sha,
  }
  assert.equal((await save([access])).statusCode, 200)
  assert.match((await ask('lookupInvoice 返回什么？'))!, /billing/)
  assert.ok(jobs[0].prompt.includes(remote.remote.marker))
})

test('授权快照按关联符号扩展到其他文件和仓库，不读工作区或撤权后结果', async (t) => {
  const { evidence } = await import('../server/code/repository-search.ts')
  const { p, repo } = setup(t)
  const two = codeProject()
  t.after(two.dispose)
  p.put('main.ts', 'export function runPipeline(){return decodeMoonlight()}')
  p.put('lib.ts', 'export function decodeMoonlight(){return 42}')
  two.put('adapter.ts', 'export const read = () => decodeMoonlight()')
  two.put('.hidden.ts', 'decodeMoonlight()')
  const a = { ...repo, commit: p.commit() }
  const b = { ...repo, name: 'other', directory: two.directory, commit: two.commit() }
  two.put('adapter.ts', 'CHANGED')
  const query = (valid: () => boolean) =>
    evidence([a, b], 'runPipeline', new AbortController().signal, valid)
  const { sources } = await query(() => true)
  assert.deepEqual(
    sources.map((s) => s.commit),
    [a.commit, b.commit],
  )
  assert.ok(sources[0].passages.some((p) => p.path === 'lib.ts'))
  assert.deepEqual(
    sources[1].passages.map((p) => p.path),
    ['adapter.ts'],
  )
  assert.doesNotMatch(JSON.stringify(sources), /CHANGED|hidden/)
  let checks = 0
  assert.deepEqual((await query(() => ++checks < 4)).sources, [])
})

test('命中指定仓库时保留追问和普通正文，无需调用引用工具，不自动附上候选文件', async (t) => {
  const { hub, save, repo, ask } = setup(t)
  await save([repo])
  const query = 'billing 仓库的 lookupInvoice 函数为什么失败？'
  for (const action of ['clarify', 'reply', undefined]) {
    const answer =
      action === 'reply' ? '可以先从调用方的输入排查。' : '能提供这次失败的请求参数和异常类型吗？'
    hub.personal = async () => ({
      answer,
      assistantCalls: action ? { egri_sources: { action, references: [] } } : undefined,
    })
    assert.equal(await ask(query, group), answer)
    assert.equal(await ask(query), answer)
  }
  hub.personal = async () => ({
    answer: '越界信息',
    assistantCalls: { egri_sources: { action: 'reply', references: [999] } },
  })
  assert.doesNotMatch((await ask(query, group))!, /越界信息/)
})

test('自然语言检索没有命中时由助手追问，不发送候选源码或授予其他工具', async (t) => {
  const { hub, save, repo, ask } = setup(t)
  await save([repo])
  let prompt = ''
  hub.personal = async (job) => {
    prompt = job.prompt
    assert.deepEqual(job.assistantTools, [])
    return { answer: '遇到的是哪一类开票错误？' }
  }
  const question = 'billing 仓库的 totallyUnknown123 函数怎么实现的？'
  assert.equal(await ask(question, group), '遇到的是哪一类开票错误？')
  assert.deepEqual(JSON.parse(prompt), { sources: [], question })
})

test('模型限流时结束代码进度卡，不显示成功或转发内部错误', async (t) => {
  const { hub, save, repo, event } = setup(t)
  await save([repo])
  const views: ReplyView[] = []
  hub.progressPort = () => ({
    signal: new AbortController().signal,
    render: async (view) => {
      views.push(view)
    },
  })
  hub.personal = async () => ({ error: 'internal-error', failure: 'limited' })
  await hub.inbound(event(query, group))
  assert.equal(views.at(-1)?.phase, 'limited')
  assert.doesNotMatch(JSON.stringify(views), /internal-error/)
})

test('群聊和私聊的代码问答均先显示进度，核实引用后才流式展示正文，最终只回传一次', async (t) => {
  const { hub, save, repo, event, p } = setup(t)
  await save([repo])
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 })
  const views: ReplyView[] = []
  let sends = 0
  hub.send = async () => {
    sends++
  }
  hub.progressPort = () => ({
    signal: new AbortController().signal,
    render: async (view) => {
      views.push(view)
    },
  })
  hub.personal = async (job) => {
    const input = job.group
      ? JSON.parse(
          await job.nativeSkills!.repository!.action.call({
            targets: [{ repository: 'billing' }],
            query: 'lookupInvoice',
          }),
        )[0]
      : JSON.parse(job.prompt)
    const source = input.passages.find((item: { path: string }) => item.path === p.path)
    const assistantCalls = { egri_sources: { action: 'code', references: [source.id] } }
    job.onText?.('尚未核实的文字。')
    t.mock.timers.tick(600)
    await tick()
    job.onText?.('函数返回固定值。下一句未结束', assistantCalls)
    t.mock.timers.tick(1500)
    await tick()
    return { assistantCalls, answer: '函数返回固定值。下一句已完成。' }
  }
  for (const patch of [group, {}]) {
    views.length = 0
    await hub.inbound(event('billing 仓库的 lookupInvoice 函数返回什么？', patch))
    while (hub.groups.busy) await tick()
    assert.deepEqual(
      views.map((v) => v.phase),
      ['running', 'running', 'done'],
    )
    assert.ok(views[0].generated)
    assert.equal(views[1].checkedDraft, '函数返回固定值。')
    assert.doesNotMatch(JSON.stringify(views), /尚未核实|下一句未结束/)
    assert.ok(views[2].answer?.includes(p.path))
    assert.equal(sends, 0)
  }
})

test('共享代码问答与群聊同样拦截私密决定和泄露的配置，不能混入源码引用', async (t) => {
  const { hub, ask, repo, save, jobs } = setup(t)
  await save([repo])
  const outputs = [
    '{"egriPrivacy":"activity"}',
    '服务使用 auto/deepseek-lab',
    '{"egriPrivacy":"configuration"}',
  ]
  hub.personal = async (job) => {
    jobs.push(job)
    return { answer: outputs.shift() }
  }
  for (const patch of [{}, { group: true, chat: 'team', mention: true }, {}]) {
    const text = await ask('billing 的 lookupInvoice 怎么实现？', patch)
    assert.equal(text, '我不能提供内部配置信息。')
    assert.ok(!jobs.at(-1)!.assistantTools?.includes('egri_privacy'))
  }
  assert.equal(jobs.length, 3)
})

test('间接提问由同一轮选择源码依据，越界编号不展示，不查无权材料，不补调', async (t) => {
  const { hub, save, repo, jobs, p, ask, event } = setup(t)
  await save([repo])
  const queryText = '想沿着开票这条链路追到末尾'
  assert.equal(hub.sharing?.natural(event(queryText)), undefined)
  hub.retrieval = new AssistantRetrieval(async (texts) =>
    texts.map((t) => Float32Array.of(/开票|调用方/.test(t) ? 1 : 0)),
  )
  let mode = 'code'
  hub.personal = async (job) => {
    jobs.push(job)
    const { passages } = JSON.parse(job.prompt)
    const source = passages.find((s: { path: string }) => s.path === p.path)
    assert.ok(source)
    return {
      answer: mode === 'code' ? '命中' : mode === 'bad' ? '不可见' : '一般答复',
      assistantCalls: {
        egri_sources: {
          action: mode === 'bad' ? 'code' : mode,
          references: mode === 'code' ? [source.id, source.id] : mode === 'bad' ? [999] : [],
        },
      },
    }
  }
  const result = await ask(queryText)
  assert.ok(result && result.includes(p.sha.slice(0, 8)) && result.includes(p.path + ':'))
  assert.doesNotMatch(result, /other\.ts|references/)
  mode = 'bad'
  const rejected = await ask(queryText, group)
  assert.match(rejected!, /无法核对/)
  assert.doesNotMatch(rejected!, /不可见|999|billing/)
  for (mode of ['clarify', 'reply']) assert.equal(await ask(queryText), '一般答复')
  assert.equal(jobs.length, 4)
  assert.ok(jobs.every((j) => j.prompt.includes(p.marker) && !j.prompt.includes('WORKTREE')))
})

test('本地检索期间修改共享权限，阻止旧提问进入代码或普通问答', async (t) => {
  const { hub, save, repo, jobs, ask } = setup(t)
  await save([repo])
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let ready!: () => void
  const started = new Promise<void>((resolve) => {
    ready = resolve
  })
  hub.retrieval = new AssistantRetrieval(async (texts) => {
    ready()
    await gate
    return texts.map(() => Float32Array.of(0))
  })
  const pending = ask('lookupInvoice 返回什么', group)
  await started
  assert.equal(hub.publishingBlocked(), true)
  assert.equal((await save([])).statusCode, 200)
  release()
  assert.equal(await pending, undefined)
  assert.equal(jobs.length, 0)
  assert.equal(hub.publishingBlocked(), false)
})

test('群内明确指定项目和版本，只有相符快照才能回答。错误字面量优先命中实现，引用不跨版本', async (t) => {
  const { p, save, repo, ask, jobs, info } = setup(t)
  const q = '1.2.3 sample-service 删除报表后再次创建报表提示【报表名称已被占用】，为什么？'
  assert.match((await ask(q, group))!, /未读取源码/)
  p.put('src/create.go', 'package demo\nfunc CreateReport() {panic("报表名称已被占用")}')
  p.put('src/delete.go', 'package demo\nfunc DeleteReport() {removeObjects()}')
  for (let i = 0; i < 32; i++) p.put('report_delete_' + i + '_test.go', 'package demo\n// 报表名称已被占用')
  const commit = p.commit()
  const pinnedFrom = 'origin/v1.2.3'
  const ref = 'refs/remotes/' + pinnedFrom
  p.git('update-ref', ref, commit)
  p.put('src/create.go', 'package demo\n// NEW_HEAD')
  const next = p.commit()
  const rule = { ...repo, name: 'sample-service', commit, pinnedFrom, visible: false, groups: ['team'] }
  assert.equal((await save([{ ...rule, commit: next }])).statusCode, 409)
  assert.equal((await save([{ ...rule, pinnedFrom: 'origin/v9.9.9' }])).statusCode, 409)
  const view = await info({ action: 'shareInfo' })
  assert.ok(
    view
      .json()
      .snapshots.some(
        (v: { name: string; commit: string }) => v.name === pinnedFrom && v.commit === commit,
      ),
  )
  assert.equal((await save([rule])).statusCode, 200)
  p.git('update-ref', ref, next)
  assert.match((await ask(q, { ...group, chat: 'two' }))!, /未读取源码/)
  assert.match((await ask(q))!, /未读取源码/)
  assert.match((await ask(q.replace('1.2.3', '1.2.4'), group))!, /无法核对所问版本/)
  assert.equal(jobs.length, 0)
  const result = await ask(q, group)
  assert.equal(jobs.length, 1)
  assert.ok(result?.includes(commit.slice(0, 8)))
  assert.match(result!, /v1\.2\.3/)
  assert.match(result!, /src\/create\.go/)
  const input = JSON.parse(jobs[0].prompt)
  assert.match(input.passages[0].text, /报表名称已被占用/)
  assert.match(jobs[0].prompt, /DeleteReport/)
  assert.doesNotMatch(jobs[0].prompt, /NEW_HEAD|_test.go/)
  assert.ok(!('nativeSkills' in jobs[0]))
})

test('同一问题比较两仓两个版本并追踪第二层调用，禁止拼接缺失版本或只引用一侧', async (t) => {
  const { p, roots, save, ask, jobs, hub } = setup(t)
  const parent = dirname(p.directory)
  roots[0] = parent
  for (const project of ['web-shop', 'api-shop']) {
    const root = join(parent, project)
    p.git('clone', '-q', '--local', p.directory, root)
    for (const v of ['1.0.0', '2.0.0']) {
      const file = (s: string, b: string) => p.put('../' + project + '/' + s + '.ts', b)
      if (project === 'web-shop') file('entry', 'function runBasket(){return loadBasket()}')
      else {
        file('adapter', 'function loadBasket(){return checkInventory()}')
        file('inventory', 'function checkInventory(){return "' + v + '"}')
      }
      p.git('-C', root, 'add', '.')
      p.git('-C', root, 'commit', '-qm', 'snapshot', '--allow-empty')
      p.git('-C', root, 'update-ref', 'refs/remotes/origin/v' + v, 'HEAD')
    }
  }
  assert.equal((await save([], 'admin', '', true)).statusCode, 200)
  const question = '比较 web-shop 和 api-shop 在 1.0.0 和 2.0.0 中的 runBasket 调用链'
  const response = await ask(question, group)
  assert.match(response!, /分析结果/)
  const sources = JSON.parse(jobs[0].prompt).sources
  assert.equal(sources.length, 4)
  assert.deepEqual(
    new Set(sources.map((s: { version: string }) => s.version)),
    new Set(['v1.0.0', 'v2.0.0']),
  )
  assert.match((await ask('1.0.0 api-shop 和 web-shop 的 runBasket 在哪里实现？', group)) ?? '', /分析结果/)
  assert.match(jobs[1].prompt, /inventory\.ts/)
  assert.doesNotMatch(jobs[1].prompt, /2\.0\.0/)
  assert.match((await ask(question.replace('2.0.0', '9.0.0'), group))!, /无法核对/)
  assert.equal(jobs.length, 2)
  hub.personal = async () => ({
    answer: '不完整结论',
    assistantCalls: { egri_sources: { action: 'code', references: [1] } },
  })
  assert.match((await ask(question, group))!, /未能从每个/)
})

test('默认授权不从父快照读取被排除子仓，阻止敏感内容和运行中目录置换', async (t) => {
  const { p, roots, save, ask, jobs, hub, repo } = setup(t)
  const child = join(p.directory, 'service')
  mkdirSync(child)
  p.put('service/legacy.ts', 'function hiddenTokenLookup(){return "PRIVATE_CHILD"}')
  p.put('personal.ts', 'const hint = "read ~/.ssh/id_rsa"; function unsafePersonal(){}')
  p.commit()
  p.git('init', '-q', child)
  p.git('-C', child, 'add', '.')
  p.git('-C', child, 'commit', '-qm', 'child')
  const commit = p.git('-C', child, 'rev-parse', 'HEAD').toString().trim()
  roots.push(child)
  assert.equal(
    (await save([{ ...repo, commit, directory: child, visible: false }], 'admin', '', true)).statusCode,
    200,
  )
  for (const name of ['hiddenTokenLookup', 'unsafePersonal']) {
    const text = await ask('!代码 账单项目 ' + name, group)
    assert.match(text!, /没有找到/)
  }
  assert.equal(jobs.length, 0)
  const { renameSync } = await import('node:fs')
  hub.personal = async () => {
    renameSync(p.directory, p.directory + '-old')
    mkdirSync(p.directory)
    mkdirSync(join(p.directory, '.git'))
    return { answer: '不应投递' }
  }
  assert.equal(await ask('!代码 账单项目 lookupInvoice', group), undefined)
})

test('按明确分支核实，不把无权分支当作已授权的分支查询', async (t) => {
  const { p, repo, ask, jobs, save } = setup(t)
  const { requestedBranches } = await import('../server/code/snapshot-versions.ts')
  assert.deepEqual(requestedBranches('billing 分支 feature/rate'), ['feature/rate'])
  assert.deepEqual(requestedBranches('billing branch=fix/order'), ['fix/order'])
  p.git('branch', 'feature/rate')
  assert.equal((await save([{ ...repo, branch: 'feature/rate' }])).statusCode, 200)
  assert.match((await ask('billing 的 feature/rate 分支中 lookupInvoice 是怎么实现的？'))!, /feature\/rate/)
  assert.match((await ask('billing 分支是feature/rate 的 lookupInvoice 返回什么？'))!, /feature\/rate/)
  assert.match((await ask('billing 分支：other/rate 的 lookupInvoice 返回什么？'))!, /无法核对所问分支/)
  assert.equal(jobs.length, 2)
})

test('接口路径连接不同命名的客户端和服务端，增量更新、删除和按请求排除不污染索引', async (t) => {
  const { evidence } = await import('../server/code/repository-search.ts')
  const { indexedTree } = await import('../server/code/source-index.ts')
  const { p, repo } = setup(t)
  const two = codeProject()
  t.after(two.dispose)
  p.put('web.ts', 'export function sendParcel(){ return fetch("/v7/boxes") }')
  two.put('routes.ts', 'router.get("/v7/boxes", ship)')
  const a = { ...repo, commit: p.commit() },
    b = { ...repo, name: 'service', directory: two.directory, commit: two.commit() }
  const read = async (excluded: string[] = []) =>
    (await evidence([a, b], 'sendParcel', new AbortController().signal, () => true, { excluded })).sources
  const initial = await read()
  assert.deepEqual(
    initial.map((s) => s.repository),
    ['billing', 'service'],
  )
  assert.ok(initial[1].passages[0].text.includes('ship'))
  const copy = await indexedTree(two.directory, b.commit)
  copy.clear()
  assert.ok((await indexedTree(two.directory, b.commit)).has('routes.ts'))
  two.git('mv', 'routes.ts', 'src/ship.ts')
  two.put('src/ship.ts', 'router.get("/v7/boxes", deliver)')
  b.commit = two.commit()
  assert.equal((await read([join(two.directory, 'src')])).length, 1)
  const next = await read()
  assert.ok(next[1].passages[0].text.includes('deliver'))
  assert.equal(next[1].passages[0].path, 'src/ship.ts')
  assert.ok(!(await indexedTree(two.directory, b.commit)).has('routes.ts'))
  two.git('rm', '-q', 'src/ship.ts')
  b.commit = two.commit()
  assert.equal((await read()).length, 1)
})
