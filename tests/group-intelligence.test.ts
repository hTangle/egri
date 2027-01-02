import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { realpathSync } from 'node:fs'
import type { Bot, Source, GroupPolicy, Channel, Job } from '../shared.ts'
import { AssistantRetrieval } from '../server/assistant-retrieval.ts'
import { Hub } from '../server/hub.ts'
import { discuss } from '../server/group-topics.ts'
import { Store, secret, profile, key } from '../server/store.ts'
import { appFor } from '../server/app.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { candidate } from '../server/group-participation.ts'
import { fromFeishu } from '../server/platforms.ts'
import { feishuHistory } from '../server/feishu-history.ts'

const policy: GroupPolicy = {
  activity: 'mention',
  reply: 'thread',
  groupContext: true,
  memory: true,
  participation: 'low',
}
const topic = { title: '青松验收', summary: '接口联调通过', decisions: ['周三发布'], tasks: ['验证回滚'] }
const output = (answer = '请检查错误日志', topics = [topic]) => ({
  answer,
  assistantCalls: { egri_participate: { action: 'reply', participation: 'help' }, egri_topics: { topics } },
})
const question = '求助，能帮忙看看部署失败怎么排查吗？'
function message(text = question, patch: Partial<Source> = {}): Source {
  return {
    id: key(),
    text,
    group: true,
    platform: 'feishu',
    chat: 'team',
    sender: 'user',
    mention: false,
    ...patch,
  }
}
function setup() {
  const store = new Store(':memory:', secret())
  const hub = new Hub(store)
  const owner = profile(store.accounts.get('admin')!)
  const answers: { link: Channel; text: string }[] = []
  const jobs: Job[] = []
  hub.send = async (link, text) => {
    answers.push({ link, text })
  }
  hub.readGroup = async () => [{ speaker: '成员1', text: '青松验收周三发布', quoted: true }]
  hub.personal = async (job) => {
    jobs.push(job)
    return output()
  }
  const bot: Bot = {
    id: '',
    name: '助手',
    enabled: true,
    backend: 'personal',
    prompt: 'PRIVATE',
    skills: [],
    users: [],
    rules: [],
    defaultGroupRule: policy,
  }
  bot.id = hub.saveBot(owner, bot).id
  hub.platformBots.feishu = bot.id
  const send = async (text = question, patch: Partial<Source> = {}) => {
    await hub.inbound(message(text, patch))
    await tick()
  }
  return { store, bot, owner, hub, answers, jobs, send }
}

const day = 86400000
function historyItem(text: string, time: number) {
  return {
    message_id: key(),
    chat_id: 'team',
    create_time: String(time),
    msg_type: 'text',
    sender: { id: 'guest', sender_type: 'user', id_type: 'open_id' },
    body: { content: JSON.stringify({ text }) },
  }
}

test('仅 @ 总结按单群上限向前翻页，先过滤重复、机器人、其他群和话题，时间和条数同时生效', async () => {
  const { hub, owner, bot, send, jobs } = setup()
  const now = Date.now() - 1000
  hub.saveBot(owner, {
    ...bot,
    rules: [{ ...policy, platform: 'feishu', chat: 'team', summaryDays: 14, summaryLimit: 3 }],
  })
  const starts: number[] = []
  const first = historyItem('最近', now - 1000)
  hub.readGroup = feishuHistory(
    {
      list: async (req) => {
        starts.push(Number(req!.params.start_time))
        if (!req!.params.page_token)
          return {
            data: {
              items: [
                first,
                {
                  ...historyItem('通知', now - 3000),
                  sender: { id: 'bot', sender_type: 'app', id_type: 'app_id' },
                },
              ],
              has_more: true,
              page_token: 'older',
            },
          }
        return {
          data: {
            items: [
              first,
              { ...historyItem('别群', now - day * 2), chat_id: 'other' },
              { ...historyItem('话题', now - day * 2), root_id: 'thread-root' },
              historyItem('上周一', now - day * 4),
              historyItem('更早的决定', now - day * 11),
              historyItem('超量', now - day * 12),
              historyItem('超期', now - day * 14 - 1),
            ],
            has_more: true,
            page_token: 'should-stop',
          },
        }
      },
    },
    new AbortController().signal,
  )
  await send('总结聊天记录', { mention: true, created: now })
  assert.deepEqual(starts, Array(2).fill(Math.floor((now - day * 14) / 1000)))
  const lines = JSON.parse(jobs[0].prompt).history
  assert.deepEqual(
    lines.map((l: { text: string }) => l.text),
    ['更早的决定', '上周一', '最近'],
  )
  assert.equal(lines[0].sentAt, new Date(now - day * 11).toISOString())
  assert.equal(jobs.length, 1)
  starts.length = 0
  await send('普通问答', { mention: true, created: now })
  await send('求助，帮忙总结一下讨论', { mention: false, created: now })
  assert.deepEqual(starts, Array(2).fill(Math.floor((now - day) / 1000)))
})

test('在授权范围内取齐早期材料，只分析和记账一次，翻页时撤权则不调用模型', async () => {
  for (const mode of ['partial', 'unrelated', 'expand', 'empty', 'abort']) {
    const { hub, store, owner, bot, answers, jobs, send } = setup()
    const now = Date.now() - 1000
    const settings = {
      ...bot,
      defaultGroupRule: { ...policy, reply: 'auto' as const, summaryDays: 30, summaryLimit: 32 },
    }
    hub.saveBot(owner, settings)
    let pages = 0
    hub.readGroup = feishuHistory(
      {
        list: async (req) => {
          pages++
          if (!req!.params.page_token)
            return {
              data: {
                items: Array.from({ length: 30 }, (_, i) => historyItem('近期' + i, now - i * 1000)),
                has_more: true,
                page_token: 'next',
              },
            }
          if (mode === 'partial') throw Error('timeout')
          if (mode === 'abort')
            hub.saveBot(owner, { ...settings, defaultGroupRule: { ...policy, activity: 'quiet' } })
          return {
            data: {
              items:
                mode === 'empty'
                  ? []
                  : [
                      historyItem('早期决定', now - day * 2),
                      historyItem('早期进展', now - day * 3),
                      historyItem('超过上限', now - day * 4),
                    ],
              has_more: true,
              page_token: 'next',
            },
          }
        },
      },
      new AbortController().signal,
    )
    hub.personal = async (job) => {
      jobs.push(job)
      const answer = '最终答复'
      return {
        usage: { input: 100, output: 10, context: 110 },
        answer,
        assistantCalls: {
          egri_reply: { replyMode: 'thread', discussion: mode !== 'unrelated' },
          egri_topics: { topics: [{ ...topic, title: answer }] },
        },
      }
    }
    await send('总结之前的记录', { mention: true, created: now })
    assert.equal(pages, 2, mode)
    assert.equal(jobs.length, mode === 'abort' ? 0 : 1, mode)
    if (mode !== 'abort') {
      const lines = JSON.parse(jobs[0].prompt).history
      assert.equal(lines.length, mode === 'empty' || mode === 'partial' ? 30 : 32)
      if (mode === 'expand') assert.equal(lines[0].text, '早期进展')
      assert.doesNotMatch(jobs[0].system!, /needsEarlier/)
      assert.deepEqual(store.history(jobs[0].session).at(-1)?.usage, {
        input: 100,
        output: 10,
        context: 110,
      })
      assert.equal(answers.length, 1)
      assert.match(answers[0].text, /最终答复/)
      assert.equal(!!answers[0].link.thread, true)
      assert.equal(answers[0].text.includes('未能继续'), mode === 'partial')
      assert.equal(answers[0].text.includes('缺少可核对'), mode !== 'unrelated')
    } else assert.equal(answers.length, 0)
    const expected = mode === 'abort' ? [] : ['最终答复']
    assert.deepEqual(
      store.notebook.list(bot.id).map((n) => n.title),
      expected,
      mode,
    )
    assert.equal(store.db.prepare('select count(*) n from calls').get()?.n, jobs.length)
  }
})

test('话题翻页仍受本话题和时间限制，重复游标及连续空页有界', async () => {
  const now = Date.now() - 1000
  const signal = new AbortController().signal
  for (const mode of ['cycle', 'time', 'empty']) {
    let pages = 0
    const read = feishuHistory(
      {
        list: async (req) => {
          pages++
          assert.equal(req!.params.container_id, 'thread')
          assert.equal(req!.params.start_time, undefined)
          const row = {
            ...historyItem('话题消息', now - day * (mode === 'time' ? 9 : 3)),
            thread_id: 'thread',
            root_id: 'root',
          }
          return {
            data: {
              items:
                mode === 'empty'
                  ? []
                  : [row, { ...historyItem('无关', now - day * 2), thread_id: 'other' }],
              has_more: true,
              page_token: mode === 'cycle' ? 'cycle' : String(pages),
            },
          }
        },
      },
      signal,
    )
    const lines = await read(
      message('总结', { mention: true, root: 'root', threadId: 'thread', created: now }),
      signal,
      false,
      { days: 7, limit: 10 },
    )
    assert.equal(pages, mode === 'cycle' ? 2 : mode === 'time' ? 1 : 6)
    assert.equal(lines.length, mode === 'cycle' ? 2 : 0)
    assert.ok(lines.every((l) => l.text === '话题消息'))
  }
})

test('低度只选明确求助，排除指令、其他收件人、疑似凭据、过期和已解决消息', () => {
  const { bot } = setup()
  for (const text of [
    '今晚吃什么？',
    '怎么配置这个接口？',
    '!write 求助',
    '请帮忙删除记录',
    '求助，已解决',
    '求助 password=this-is-a-test',
    '我来帮忙看看',
    '感谢大家帮忙分析',
    '求助，不用回复',
  ]) {
    assert.equal(candidate(bot, policy, message(text)), false, text)
  }
  assert.ok(candidate(bot, policy, message()))
  assert.ok(candidate(bot, policy, message('请教一下这个错误怎么复现')))
  assert.ok(candidate(bot, policy, message('Can anyone help me troubleshoot this?')))
  assert.ok(!candidate(bot, policy, message(question, { created: Date.now() - 130000 })))
  assert.ok(!candidate(bot, { ...policy, participation: 'off' }, message()))
  assert.ok(candidate(bot, { ...policy, participation: 'medium' }, message('怎么配置这个接口？')))
  assert.ok(!candidate(bot, { ...policy, participation: 'medium' }, message('线上服务不可用')))
  assert.ok(candidate(bot, { ...policy, participation: 'high' }, message('线上服务不可用')))
  const incoming = fromFeishu(
    {
      sender: { sender_id: { open_id: 'user' }, sender_type: 'user' },
      message: {
        chat_id: 'team',
        chat_type: 'group',
        message_id: 'msg',
        mentions: [{ id: { open_id: 'other' }, key: 'other' }],
        message_type: 'text',
        content: JSON.stringify({ text: question }),
      },
    },
    'bot',
  )!
  assert.equal(incoming.addressed, true)
  assert.ok(!candidate(bot, policy, incoming))
})

test('未 @ 先过滤后只读分析，跳过、不合规、写入或失败不发声、不建记录和申请', async () => {
  const { store, hub, send, answers, bot } = setup()
  let reads = 0,
    calls = 0
  hub.readGroup = async (_e, _signal, proactive) => {
    assert.equal(proactive, true)
    reads++
    return []
  }
  for (let i = 0; i < 100; i++) hub.receive(message('今天晚上大家都去吃什么？'))
  assert.equal(store.db.prepare('select count(*) n from received').get()?.n, 0)
  const outputs = [
    { answer: '{"action":"skip","answer":"不要发出"}' },
    { answer: '不合规' },
    { answer: '{"action":"write"}' },
    { answer: '[[WRITE_REQUEST]]' },
    output('password=test'),
    { error: '未连接' },
  ]
  for (const result of outputs) {
    hub.personal = async () => {
      calls++
      return result
    }
    await send(question, { chat: 'chat-' + calls })
  }
  assert.equal(reads, outputs.length)
  assert.equal(calls, outputs.length)
  assert.deepEqual(answers, [])
  assert.deepEqual(store.sessions.all(), [])
  assert.deepEqual(store.notebook.list(bot.id), [])
  assert.deepEqual(store.groupRequests.all(), [])
})

test('低度分析按群冷却，允许直接 @ 追问，单群优先，自动发言按原话题投递且去重', async () => {
  const { store, hub, bot, owner, answers, send, jobs } = setup()
  const rule = { ...policy, platform: 'feishu' as const, chat: 'silent' }
  hub.saveBot(owner, {
    ...bot,
    rules: [
      { ...rule, activity: 'quiet' },
      { ...rule, chat: 'off', participation: 'off' },
      { ...rule, chat: 'active', participation: 'high', memory: false },
    ],
  })
  await send(question, { chat: 'silent', mention: true })
  await send(question, { chat: 'off' })
  await send('服务出现故障', { chat: 'active' })
  await send(question, { root: 'topic', id: 'id' })
  await send(question, { root: 'topic', id: 'id' })
  await send(question, { root: 'other' })
  await send('问题一', { mention: true, root: 'direct1' })
  await send('问题二', { mention: true, root: 'direct2' })
  assert.equal(answers.length, 4)
  assert.equal(jobs.length, 4)
  assert.deepEqual(
    answers.slice(1).map((r) => r.link.thread),
    ['topic', 'direct1', 'direct2'],
  )
  assert.equal(jobs[0].project, undefined)
  assert.doesNotMatch(JSON.stringify(jobs), /PRIVATE/)
  assert.ok(store.notebook.list(bot.id).every((m) => m.chat === 'team'))
  assert.equal(store.sessions.all().length, 2)
})

test('同范围摘要可供追问，群、智能体、话题及引用之间不互相召回，过滤疑似凭据', async () => {
  const { store, bot, jobs, send } = setup()
  const book = store.notebook
  const same = { mention: true, threadId: 't1', root: 'r' }
  await send('总结一下', same)
  await send('青松有什么进展', same)
  assert.equal(JSON.parse(jobs[1].prompt).memory[0].title, topic.title)
  assert.equal(book.list(bot.id).length, 1)
  for (const patch of [{ chat: 'other' }, { threadId: 't2' }, { threadId: undefined, root: 'r' }]) {
    assert.deepEqual((await book.recall(bot.id, message('回顾', { ...same, ...patch }))).memory, [])
  }
  assert.deepEqual((await book.recall('other', message('回顾', same))).memory, [])
  const main = message('青松验收')
  book.save(bot.id, main, [
    topic,
    { ...topic, title: '别的项目', summary: 'token=test' },
    { ...topic, title: '苹果采购', summary: '采购中', decisions: [], tasks: [] },
  ])
  assert.deepEqual(
    (await book.recall(bot.id, main)).memory.map((n) => n.title).sort(),
    ['青松验收', '苹果采购'].sort(),
  )
  assert.equal((await book.recall(bot.id, message('总结'))).memory.length, 2)
  assert.deepEqual((await book.recall(bot.id, message('总结', { parent: 'quote' }))).memory, [])
  assert.equal(book.list(bot.id).length, 3)
})

test('在群里首次提问后转话题追问，仅接续根消息对应的摘要', async () => {
  const { bot, store } = setup()
  const book = store.notebook
  book.save(bot.id, message('青松验收', { id: 'root' }), [topic])
  book.save(bot.id, message('别的讨论'), [{ ...topic, title: '别的项目' }])
  const next = message('继续', { threadId: 'thread', root: 'root' })
  assert.deepEqual(
    (await book.recall(bot.id, next)).memory.map((n) => n.title),
    ['青松验收'],
  )
  book.save(bot.id, next, [{ ...topic, summary: '最终验收通过' }])
  assert.deepEqual(
    (await book.recall(bot.id, next)).memory.map((n) => n.summary),
    ['最终验收通过'],
  )
  assert.deepEqual((await book.recall(bot.id, { ...next, threadId: 'other', root: 'other' })).memory, [])
})

test('按需召回历史话题，不按条数或时间淘汰，单群关记忆和换应用清除对应摘要', async () => {
  const { bot, store, hub, owner } = setup()
  const book = store.notebook
  for (let i = 0; i < 30; i++) book.save(bot.id, message(), [{ ...topic, title: '标题' + i }])
  assert.equal(book.list(bot.id).length, 30)
  assert.ok(book.list(bot.id).some((m) => m.title === '标题0'))
  store.db.exec('UPDATE group_memory SET updated=1')
  assert.ok((await book.recall(bot.id, message('标题0'))).memory.some((n) => n.title === '标题0'))
  store.cleanup()
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM group_memory').get()?.n, 30)
  for (const chat of ['team', 'other']) book.save(bot.id, message(question, { chat }), [topic])
  hub.saveBot(owner, { ...bot, rules: [{ ...policy, platform: 'feishu', chat: 'team', memory: false }] })
  assert.deepEqual(
    book.list(bot.id).map((m) => m.chat),
    ['other'],
  )
  hub.changePlatform('feishu', undefined, true)
  assert.deepEqual(book.list(bot.id), [])
})

test('主动判断中 @ 抢先，连续提问依序答复，取消过期主动回复', async () => {
  const { hub, answers, send, store, bot } = setup()
  let firstSignal: AbortSignal | undefined
  let finish!: () => void
  hub.personal = async (job, signal) => {
    const { question: text } = JSON.parse(job.prompt)
    if (text === question) {
      firstSignal = signal
      await new Promise<void>((resolve) => {
        finish = resolve
      })
      return output('迟到的主动答复')
    }
    return output(text, [])
  }
  await send()
  await send('一', { mention: true, root: 'a' })
  await send('二', { mention: true, root: 'b' })
  assert.ok(firstSignal?.aborted)
  finish()
  await tick()
  assert.deepEqual(
    answers.map((a) => [a.link.thread, a.text]),
    [
      ['a', '一'],
      ['b', '二'],
    ],
  )
  assert.equal(store.notebook.list(bot.id).length, 0)
})

test('主动生成中撤权、改静默或求助者说已解决时不发送、不保存', async () => {
  for (const reason of ['disable', 'withdraw', 'quiet', 'disconnect']) {
    const { store, bot, owner, hub, send, answers } = setup()
    let finish!: () => void
    const event = message(question, { threadId: 'thread' })
    let valid = true
    hub.personal = async () => {
      await new Promise<void>((r) => {
        finish = r
      })
      return output()
    }
    await hub.dispatch(event, () => valid)
    await tick()
    if (reason === 'disable')
      hub.saveMember(owner, {
        id: '',
        name: '停用',
        role: 'member',
        ids: { feishu: event.sender },
        enabled: false,
      })
    if (reason === 'quiet')
      hub.saveBot(owner, { ...bot, defaultGroupRule: { ...policy, activity: 'quiet' } })
    if (reason === 'withdraw') await send('已解决，谢谢', { threadId: 'thread' })
    if (reason === 'disconnect') valid = false
    finish()
    await tick()
    assert.deepEqual(answers, [], reason)
    assert.equal(store.notebook.list(bot.id).length, 0)
  }
})

test('主动参与不给写入授权，直接 @ 的普通群成员也不能借模型提交申请，模型漏答时请求补充', async () => {
  const { store, hub, answers, send } = setup()
  let calls = 0
  hub.personal = async () => {
    calls++
    return { assistantCalls: { egri_reply: { action: 'write' } } }
  }
  await send()
  await send('!write 修改文档', { mention: true })
  await send('替我调整下文档好吗', { mention: true })
  assert.equal(calls, 2)
  assert.equal(store.groupRequests.all().length, 0)
  assert.equal(answers.length, 2)
  for (const a of answers) {
    assert.match(a.text, /管理员/)
    assert.doesNotMatch(a.text, /已执行/)
  }
  hub.personal = async () => ({ answer: '{"action":"skip"}' })
  await send('还有吗', { mention: true })
  assert.match(answers.at(-1)!.text, /补充/)
})

test('群摘要接口仅原生所有者可查看和删除，不能跨接入删除', async (t) => {
  const { store, bot, owner, hub } = setup()
  const runtime = new Runtime(store, {
    roots: [realpathSync(tmpdir())],
    files: { claude: 'test' },
    run: async () => {
      throw Error('不应执行')
    },
  })
  const app = appFor(hub, { runtime })
  t.after(() => app.close())
  const other = hub.saveMember(owner, { id: '', name: '其他管理员', role: 'admin', enabled: true, ids: {} })
  const cookies = { egri_native: store.ticket(owner.id) }
  const forbidden = { egri_native: store.ticket(other.id) }
  store.notebook.save(bot.id, message(), [topic])
  const [note] = store.notebook.list(bot.id)
  const url = '/api/group-memories'
  assert.equal((await app.inject({ url, cookies: forbidden })).statusCode, 403)
  assert.equal((await app.inject({ url, cookies })).json().items[0].title, topic.title)
  const forget = (auth = cookies, id = bot.id) =>
    app.inject({
      url: '/api/group-forget',
      method: 'POST',
      cookies: auth,
      payload: { id: note.id, bot: id },
    })
  assert.equal((await forget(forbidden)).statusCode, 403)
  assert.equal((await forget(cookies, 'different')).statusCode, 409)
  assert.equal((await forget()).statusCode, 200)
  assert.equal((await forget()).statusCode, 409)
  assert.deepEqual(store.notebook.list(bot.id), [])
  for (let i = 0; i <= 200; i++) store.notebook.save(bot.id, message(), [{ ...topic, title: '记录' + i }])
  const first = (await app.inject({ url, cookies })).json()
  assert.ok(first.more)
  assert.equal(first.items.length, 50)
  const last = (await app.inject({ url: url + '?page=4', cookies })).json()
  assert.equal(last.items[0].title, '记录0')
  assert.equal(last.more, false)
  assert.equal((await app.inject({ url: url + '?page=4', cookies: forbidden })).statusCode, 403)
})

test('单独 @ 可获得帮助，含凭据的请求不入库，模型超时只回安全提示', async () => {
  const { hub, store, send, answers, jobs } = setup()
  const event = fromFeishu(
    {
      sender: { sender_id: { open_id: 'guest' }, sender_type: 'user' },
      message: {
        chat_id: 'team',
        chat_type: 'group',
        message_id: key(),
        mentions: [{ id: { open_id: 'bot' }, key: '@bot' }],
        message_type: 'text',
        content: JSON.stringify({ text: '@bot' }),
      },
    },
    'bot',
  )!
  await hub.inbound(event)
  assert.match(answers[0].text, /可以 @/)
  await send('请帮忙查一下 password=madeup', { mention: true })
  assert.match(answers[1].text, /移除敏感信息/)
  assert.equal(store.sessions.all().length, 0)
  assert.equal(jobs.length, 0)
  hub.personal = async () => ({ error: 'private failure', failure: 'timeout' })
  await send('提问', { mention: true })
  assert.match(answers[2].text, /超时/)
  assert.doesNotMatch(answers[2].text, /private/)
})

test('群记忆保存在本机，重建连接后仍可召回，逐条删除立即生效', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'egri-notebook-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = join(dir, 'test.db')
  const token = secret()
  const first = new Store(db, token)
  const e = message('青松验收')
  first.notebook.save('bot', e, [topic])
  first.db.close()
  const second = new Store(db, token)
  try {
    assert.equal((await second.notebook.recall('bot', e)).memory[0].title, topic.title)
    second.notebook.delete('bot', second.notebook.list('bot')[0].id)
    assert.deepEqual((await second.notebook.recall('bot', e)).memory, [])
  } finally {
    second.db.close()
  }
})

test('群内同义改写按范围内的编号合并，越界编号和并发编辑不能覆盖', async () => {
  const { store, bot, hub, send, owner } = setup()
  const book = store.notebook
  store.memory.add(bot.id, owner.id, 'project', 'PRIVATE_ENTRY', 'manual')
  book.save(bot.id, message(), [topic])
  book.save(bot.id, message('', { chat: 'other' }), [{ ...topic, title: 'OTHER_GROUP' }])
  book.save(bot.id, message('', { threadId: 'remote' }), [{ ...topic, title: 'OTHER_THREAD' }])
  const current = async () => (await book.recall(bot.id, message())).memory
  const inputs: string[] = []
  let target = 1
  hub.personal = async (job) => {
    inputs.push(job.prompt)
    return output('完成', [
      { ...topic, title: '同义改写', summary: '周四确认上线', replaces: target } as typeof topic,
    ])
  }
  await send('何时投产？', { mention: true })
  assert.match(inputs[0], /青松验收/)
  assert.doesNotMatch(inputs[0], /PRIVATE_ENTRY|OTHER_GROUP|OTHER_THREAD/)
  assert.equal((await current()).length, 1)
  assert.equal((await current())[0].title, topic.title)
  assert.equal((await current())[0].summary, '周四确认上线')
  target = 2
  await send('重新确认', { mention: true })
  assert.equal((await current()).length, 1)
  hub.personal = async () => {
    const item = book.list(bot.id).find((n) => n.title === topic.title)!
    book.edit(bot.id, item.id, item.updated, { summary: '管理员确认', decisions: [], tasks: [] })
    return output()
  }
  await send('请更新', { mention: true })
  assert.equal((await current())[0].summary, '管理员确认')
})

test('群总结只按当前快照补可核对的引用、时间及缺失说明，无二次调用', async (t) => {
  const { hub, send, answers, store } = setup()
  t.after(() => store.db.close())
  let n = 0
  hub.readGroup = async () => [
    { speaker: '成员1', text: '原记录', sentAt: '2026-01-03T03:21:00Z', quoted: true },
    { speaker: '成员2', text: 'password=hidden' },
    { speaker: '成员3', text: '通过', replyTo: 1 },
  ]
  hub.personal = async () => {
    n++
    return { answer: '确认 [3]', assistantCalls: { egri_reply: { citations: [1, 1, 2, 3, 99] } } }
  }
  await send('请总结讨论', { mention: true, threadId: 'thread', root: 'origin' })
  assert.equal(n, 1)
  assert.match(answers[0].text, /本话题.*3 条/)
  assert.match(answers[0].text, /11:21:00 · 成员1 · 被引用/)
  assert.match(answers[0].text, /成员3 · 回复 \[1\]/)
  assert.match(answers[0].text, /缺少可核对/)
  assert.doesNotMatch(answers[0].text, /hidden|成员2|99|原记录/)
})
test('低度参与抑制重复问题但不跨群、话题或抑制 @', async (t) => {
  const { hub, bot, store, send, jobs } = setup()
  t.after(() => store.db.close())
  const original = Date.now
  let now = original()
  t.mock.method(Date, 'now', () => now)
  await send(question)
  now += 610000
  await send(question)
  assert.equal(jobs.length, 1)
  await send(question, { mention: true })
  await send(question, { threadId: 'other' })
  await send(question, { chat: 'different' })
  assert.equal(jobs.length, 4)
  hub.saveBot(profile(store.accounts.get('admin')!), {
    ...bot,
    defaultGroupRule: { ...policy, reply: 'quote' },
  })
})

test('群助手不公开部署信息，也不把受保护的回复写进话题', async (t) => {
  const { store, hub, answers, send, jobs } = setup()
  t.after(async () => {
    await hub.close()
    store.db.close()
  })
  const admin = store.accounts.get('admin')!
  admin.ids.feishu = 'owner'
  store.accounts.put(admin)
  hub.personal = async (job) => {
    jobs.push(job)
    return { answer: '{"egriPrivacy":"configuration"}' }
  }
  await send('这条消息背后是谁在做推理？', { mention: true, sender: 'owner' })
  assert.equal(jobs.length, 1)
  assert.ok(!jobs[0].assistantTools?.includes('egri_privacy'))
  assert.match(answers[0].text, /不能提供内部配置/)
  hub.personal = async () => output('服务通过 auto/deepseek-lab 运行。')
  await send('介绍一下这个服务', { mention: true })
  assert.match(answers[1].text, /不能提供内部配置/)
  hub.personal = async () =>
    output('无新的讨论。', [{ ...topic, summary: '服务通过 auto/deepseek-lab 运行。' }])
  await send('请更新话题', { mention: true })
  assert.match(answers[2].text, /无新的讨论/)
  hub.personal = async () => ({ answer: '{"egriPrivacy":"activity"}' })
  for (const sender of ['owner', 'member']) {
    await send('最近经手过哪些工作？', { mention: true, sender })
    assert.match(answers.at(-1)!.text, /不能提供内部配置/)
    assert.doesNotMatch(answers.at(-1)!.text, /管理员私密|待审核|egriPrivacy/)
  }
  assert.equal(store.db.prepare('select count(*) n from group_memory').get()?.n, 0)
})

test('换一种说法求助只分析一次，主动参与由答复决定，缺少类别或超出当前程度不发送', async () => {
  const { hub, send, answers, jobs, bot, store } = setup()
  const text = '劳驾各位给支个招，项目启动后白屏'
  assert.equal(candidate(bot, policy, message(text)), false)
  let queries = 0
  hub.retrieval = new AssistantRetrieval(async (texts) => {
    if (texts.length === 1) queries++
    return texts.map((t) => Float32Array.of(t.includes('支个招') ? 1 : 0))
  })
  for (const participation of ['question', 'incident', undefined, 'help']) {
    hub.personal = async (job) => {
      jobs.push(job)
      return {
        answer: '请先核对控制台',
        assistantCalls: {
          egri_participate: { action: 'reply', participation },
          egri_topics: { topics: [topic] },
        },
      }
    }
    const patch = { chat: 'room-' + participation }
    await send(text, patch)
    await send(text, patch)
  }
  assert.equal(queries, 4)
  assert.equal(jobs.length, 4)
  assert.deepEqual(
    answers.map((a) => a.link.chat),
    ['room-help'],
  )
  assert.deepEqual(
    store.notebook.list(bot.id).map((m) => m.chat),
    ['room-help'],
  )
  assert.equal(hub.publishingBlocked(), false)
})

test('主动筛选期间撤回求助、禁用或 @，不能继续生成旧答复', async () => {
  for (const action of ['withdraw', 'disable', 'mention']) {
    const { hub, bot, owner, send, jobs } = setup()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    hub.retrieval = new AssistantRetrieval(async (texts) => {
      if (texts.length === 1 && texts[0] === question) await gate
      return texts.map(() => Float32Array.of(0))
    })
    const pending = send()
    await tick()
    assert.equal(hub.publishingBlocked(), true)
    if (action === 'withdraw') await send('已经解决，谢谢')
    if (action === 'disable') hub.saveBot(owner, { ...bot, enabled: false })
    if (action === 'mention') await send('现在请回答新问题', { mention: true })
    release()
    await pending
    assert.equal(jobs.length, action === 'mention' ? 1 : 0, action)
    if (jobs.length) assert.match(jobs[0].prompt, /现在请回答新问题/)
  }
})

test('回顾意图可以从语义召回，转述、粘贴和否定不扩大窗口，命令不查向量', async () => {
  const { hub, owner, bot, send, jobs } = setup()
  const windows: (number | undefined)[] = []
  const queries: string[] = []
  hub.saveBot(owner, { ...bot, defaultGroupRule: { ...policy, summaryDays: 7 } })
  hub.retrieval = new AssistantRetrieval(async (texts) => {
    if (texts.length === 1) queries.push(texts[0])
    return texts.map((t) => Float32Array.of(t.includes('拍板') ? 1 : 0))
  })
  hub.readGroup = async (_event, _signal, _proactive, scope) => {
    windows.push(scope?.days)
    return []
  }
  const text = '我刚回来，大家最后拍板的是哪天'
  const ordinary = [
    '请改写这句话：' + text,
    '不要翻历史，只解释拍板的意思',
    '不要总结之前的讨论，直接回答问题',
    '帮我总结发布记录',
    '请总结附件的讨论',
  ]
  for (const q of [text, ...ordinary, '!write 修改文档']) await send(q, { mention: true })
  assert.deepEqual(windows, [7, ...ordinary.map(() => undefined)])
  assert.equal(queries.length, 1 + ordinary.length)
  assert.equal(jobs.length, 1 + ordinary.length)
})

test('没有离线模型时沿用基础筛选，不补发分类请求', async () => {
  const { hub, send, jobs, answers } = setup()
  hub.retrieval = new AssistantRetrieval(async () => {
    throw Error('offline')
  })
  await send('今天晚上大家都去吃什么？')
  await send()
  assert.equal(jobs.length, 1)
  assert.equal(answers.length, 1)
  assert.equal(hub.retrieval.busy, false)
})

test('直接提问只取明确正文，丢失辅助字段不能升级话题、主动参与或登记记忆', async (t) => {
  const { hub, store, bot, answers, send } = setup()
  t.after(async () => {
    await hub.close()
    store.db.close()
  })
  const body = '请求示例\n\n```sh\ncurl "https://api.example.invalid/?Action=List"\n```'
  const samples = [
    { answer: body, topics: [topic], replyMode: 'thread' },
    { action: null, answer: body, discussion: null, citations: 'bad' },
    { action: 'reply', answer: body, topics: 'bad', replyMode: 3 },
    { action: 'reply', answer: body, topics: [topic], egriTask: { title: 'PRIVATE' } },
    { answer: body, memory: { action: 'add', text: 'PRIVATE' } },
  ]
  let calls = 0
  hub.personal = async () => ({
    answer: JSON.stringify(samples[calls++]),
    usage: { input: 20, output: 10 },
  })
  for (const _ of samples) {
    await send('给个请求示例', { mention: true })
    assert.equal(answers.at(-1)?.text, body)
  }
  assert.equal(calls, samples.length)
  assert.equal(answers.length, calls)
  assert.deepEqual(store.notebook.list(bot.id), [])
  hub.personal = async () => ({
    answer: JSON.stringify({ answer: body, participation: 'help', topics: [topic] }),
  })
  await send()
  assert.equal(answers.length, calls)
  assert.deepEqual(store.notebook.list(bot.id), [])
})

test('话题快照损坏或整批摘要写入中途失败仍保留一次群答复和用量，不留下半条记录', async (t) => {
  const { store, bot, hub, send, answers } = setup()
  t.after(async () => {
    await hub.close()
    store.db.close()
  })
  let calls = 0
  hub.personal = async () => {
    calls++
    return {
      ...output('按周三安排', [topic, { ...topic, title: '下一步' }]),
      usage: { input: 55, output: 13 },
    }
  }
  store.db.exec(
    "CREATE TEMP TRIGGER bad_note BEFORE INSERT ON group_memory WHEN NEW.note LIKE '%下一步%' BEGIN SELECT RAISE(ABORT,'PRIVATE'); END",
  )
  await send('安排是什么', { mention: true })
  assert.equal(answers.at(-1)?.text, '按周三安排')
  assert.deepEqual(store.notebook.list(bot.id), [])
  store.db.exec('DROP TRIGGER bad_note')
  store.db
    .prepare("INSERT INTO group_memory(id,bot,chat,scope,updated,note) VALUES(?,?,'team','',?,?)")
    .run('bad', bot.id, Date.now(), '{')
  await send('安排是什么', { mention: true })
  assert.equal(answers.at(-1)?.text, '按周三安排')
  assert.equal(answers.length, 2)
  assert.equal(calls, 2)
  assert.equal(store.db.prepare('SELECT count(*) n FROM group_memory').get()?.n, 1)
  assert.equal(store.ledger.report('*').rows.length, 2)
})

test('群答复拒绝重复键、伪造指令、嵌套协议和混入的私密内容', async (t) => {
  const { hub, store, answers, send, bot } = setup()
  t.after(async () => {
    await hub.close()
    store.db.close()
  })
  for (const answer of [
    '{"action":"skip","action":"reply","answer":"PRIVATE"}',
    '{"action":"reply","answer":"ok","answ\\u0065r":"PRIVATE"}',
    '{"action":"reply","answer":"PRIVATE","egriPrivacy":"activity"}',
    JSON.stringify({
      action: 'reply',
      answer: '正文\n{"egriTask":"track","title":"PRIVATE"}',
      topics: [topic],
    }),
    JSON.stringify({ action: 'reply', answer: '正文\n{"topics":[{"title":"PRIVATE"}]}', topics: [topic] }),
    '草稿\n```json\n{"topics":[{"title":"PRIVATE"}]}\n```',
  ]) {
    hub.personal = async () => ({ answer })
    await send('讨论一下', { mention: true })
    assert.doesNotMatch(answers.at(-1)!.text, /PRIVATE|egriTask|topics/)
  }
  assert.deepEqual(store.notebook.list(bot.id), [])
})

test('旧版完整群答复只能显示给直接提问者，不能主动发言、换话题、写记忆或申请写入', async (t) => {
  const { hub, bot, owner, store, answers, send } = setup()
  t.after(async () => {
    await hub.close()
    store.db.close()
  })
  hub.saveBot(owner, { ...bot, defaultGroupRule: { ...policy, reply: 'auto' } })
  hub.personal = async () => ({
    answer: JSON.stringify({
      action: 'reply',
      answer: '可以核实日志。',
      replyMode: 'thread',
      participation: 'help',
      topics: [topic],
    }),
  })
  await send(question, { mention: false })
  assert.equal(answers.length, 0)
  await send(question, { mention: true })
  assert.equal(answers.length, 1)
  assert.equal(answers[0].link.thread, undefined)
  assert.equal(answers[0].text, '可以核实日志。')
  hub.personal = async () => ({ answer: '{"action":"write"}' })
  await send('请改代码', { mention: true, sender: 'owner' })
  assert.equal(store.groupRequests.all().length, 0)
  assert.deepEqual(store.notebook.list(bot.id), [])
})

test('同轮合并、更新和遗忘使用可见编号与本轮证据，保留正文，拒绝整批冲突', async (t) => {
  const { hub, store, bot, answers, send } = setup()
  t.after(async () => {
    await hub.close()
    store.db.close()
  })
  const book = store.notebook
  const event = message('迁移', { mention: true })
  const record = (title: string) => ({ ...topic, title })
  book.save(bot.id, event, [record('北馆'), record('演练'), record('旧活动')])
  const merged = { ...record('北馆演练'), summary: '周四' }
  let calls = 0
  hub.personal = async (job) => {
    calls++
    const hits = JSON.parse(job.prompt).memory as { title: string; n: number }[]
    const ref = (title: string) => hits.find((n) => n.title === title)!.n
    const update =
      calls === 1
        ? {
            topics: [{ ...merged, merge: [ref('北馆'), ref('演练')] }],
            forget: [{ n: ref('旧活动'), evidence: '旧活动已取消' }],
          }
        : calls === 2
          ? { topics: [{ ...merged, replaces: ref('北馆演练'), summary: '周五' }] }
          : {
              topics: [record('无效批次')],
              forget: [
                { n: 1, evidence: calls === 3 ? '伪造引文' : '已失效' },
                ...(calls === 4 ? [{ n: 1, evidence: '已失效' }] : []),
              ],
            }
    return { answer: '**答复**', assistantCalls: { egri_topics: update } }
  }
  await send('北馆和演练是同一件事，旧活动已取消', { mention: true })
  assert.deepEqual(
    book.list(bot.id).map((n) => n.summary),
    ['周四'],
  )
  await send('改周五', { mention: true })
  const kept = book.list(bot.id)
  assert.deepEqual(
    kept.map((n) => n.summary),
    ['周五'],
  )
  for (let i = 0; i < 2; i++) {
    await send('旧活动已失效', { mention: true })
    assert.deepEqual(book.list(bot.id), kept)
  }
  await send('已失效', { mention: true, threadId: 'child', root: event.id })
  assert.deepEqual(book.list(bot.id), kept)
  assert.equal(answers.length, 5)
  assert.ok(answers.every((a) => a.text === '**答复**'))
  assert.equal(calls, 5)
})

test('向量召回跨页、跨重启，仅在授权分区索引，撤权和删除立刻生效', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'egri-index-'))
  const file = join(dir, 'test.db')
  const token = secret()
  let store = new Store(file, token)
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const e = message('出差报销额度')
  const data = { ...topic, title: '异地住宿', summary: '每晚四百元' }
  const excluded = { ...topic, title: '不可见' }
  const save = (patch: Partial<Source>, bot = 'b') =>
    store.notebook.save(bot, { ...message(), ...patch }, [excluded])
  store.notebook.save('b', message(), [data])
  store.db.exec('UPDATE group_memory SET updated=1')
  for (let i = 0; i < 260; i++) store.notebook.save('b', message(), [{ ...topic, title: '构建' + i }])
  save({ threadId: 'other' })
  save({ chat: 'elsewhere' })
  save({}, 'other')
  save({ group: false })
  store.notebook.save('b', message(), [excluded], [{ name: 'project', stamp: 'old' }])
  store.memory.add('b', 'admin', 'project', '不可见', 'manual')
  const encoded: string[] = []
  const local = new AssistantRetrieval(async (texts) =>
    texts.map((s) => {
      encoded.push(s)
      const v = new Float32Array(512)
      v[s === e.text || s.includes(data.summary) ? 0 : 1] = 1
      return v
    }),
  )
  const recall = () => store.notebook.recall('b', e, () => false, local)
  const first = await recall()
  assert.ok(first.memory.length <= 8)
  assert.ok(first.memory.some((n) => n.title === data.title))
  assert.doesNotMatch(JSON.stringify(first.memory), /不可见|replies|stamp|origin|vector/)
  assert.equal(encoded.length, 262)
  assert.ok(!encoded.some((s) => s.includes('不可见')))
  const count = () => store.db.prepare('SELECT COUNT(*) n FROM topic_vectors').get()!.n
  assert.equal(count(), 261)
  store.db.close()
  store = new Store(file, token)
  assert.deepEqual((await recall()).memory, first.memory)
  assert.equal(encoded.length, 263)
  assert.deepEqual((await store.notebook.recall('b', { ...e, group: false })).memory, [])
  const cached = await store.notebook.recall('b', e, () => true, local)
  const hint = cached.memory.find((n) => n.sourceHint)!
  assert.ok(hint)
  assert.ok(!cached.apply({ forget: [], topics: [{ ...topic, replaces: hint.n }] }, () => true))
  assert.doesNotMatch(JSON.stringify((await recall()).memory), /不可见/)
  const old = store.notebook.list('b', 0, 300).find((n) => n.title === data.title)!
  const snapshot = await recall()
  assert.ok(
    store.notebook.edit('b', old.id, old.updated, { summary: '另外安排', tasks: [], decisions: [] }),
  )
  assert.ok(!snapshot.current())
  assert.equal(count(), 261)
  assert.ok(!(await recall()).memory.some((n) => n.summary === data.summary))
  assert.equal(count(), 262)
  store.notebook.delete('b', old.id)
  assert.equal(count(), 261)
  store.notebook.prune('b', () => false)
  assert.equal(count(), 0)
})

test('检索时删除的记录不能回填向量，离线时仍可按标题查旧记录', async (t) => {
  const { store, bot } = setup()
  t.after(() => store.db.close())
  const book = store.notebook
  book.save(bot.id, message(), [
    topic,
    ...Array.from({ length: 15 }, (_, i) => ({ ...topic, title: '其他' + i })),
  ])
  const old = book.list(bot.id).at(-1)!
  const e = message(topic.title)
  const offline = new AssistantRetrieval(async () => {
    throw Error('offline')
  })
  assert.ok((await book.recall(bot.id, e, undefined, offline)).memory.some((n) => n.title === topic.title))
  const local = new AssistantRetrieval(async (texts) => {
    if (texts.length > 1) book.delete(bot.id, old.id)
    return texts.map(() => new Float32Array(512))
  })
  const stale = await book.recall(bot.id, e, undefined, local)
  assert.equal(stale.current(), false)
  assert.equal(store.db.prepare('SELECT 1 FROM topic_vectors WHERE id=?').get(old.id), undefined)
})

test('同轮含受限资料时按公开证据更新日期并保留旧地点，不能转存受限内容', async (t) => {
  const { hub, store, bot } = setup()
  t.after(async () => {
    await hub.close()
    store.db.close()
  })
  const e = message('读书会改到周五，地点不变', { mention: true })
  const note = { title: '读书会', summary: '读书会周四在南楼举办', tasks: [], decisions: [] }
  store.notebook.save(bot.id, message(), [note])
  const signal = AbortSignal.timeout(3000)
  const material = {
    system: '受限资料',
    sources: [],
    answer: '受限资料',
    skills: [],
    refs: [],
    scope: 'group:team',
  }
  for (const text of ['在南楼举办', '受限资料']) {
    hub.personal = async () => ({
      answer: '周五在南楼举办',
      assistantCalls: {
        egri_topics: { topics: [{ title: note.title, replaces: 1, summary: ['读书会改到周五', text] }] },
      },
    })
    const result = await discuss({ hub, bot, rule: policy, e, material, signal, valid: () => true })
    assert.equal(result?.answer, '周五在南楼举办')
    assert.equal(store.notebook.list(bot.id)[0].summary, '读书会改到周五\n在南楼举办')
  }
})
