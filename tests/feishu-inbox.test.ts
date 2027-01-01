import './fixtures/test-plugins.ts'
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { assistantDefaults, type Source } from '../shared.ts'
import { appFor } from '../server/app.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { Hub } from '../server/hub.ts'
import { feishuMessages } from '../server/feishu-messages.ts'
import { Store, secret, Records, summary } from '../server/store.ts'
import { PlatformStorage, type SavedConnection } from '../server/platform-storage.ts'
import type { Connector, Deliver, TopicPort } from '../server/platforms.ts'
import { privateHistory, type ReadPrivate } from '../server/feishu-inbox.ts'
import { reviewLinks, reviewMaterial, type MergeRequest } from '../server/code/merge-request.ts'
import { ownerReviewEvent } from '../server/code/private-review.ts'

function event(id: string): Source {
  return {
    platform: 'feishu',
    sender: 'owner',
    chat: 'private',
    id,
    text: id,
    mention: false,
    group: false,
    created: Date.now(),
  }
}
async function until(done: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (done()) return
    await sleep(10)
  }
  assert.fail('等待入站处理超时')
}
async function fixture(
  t: TestContext,
  options: {
    sendReply?: Deliver
    readQuote?: Deliver['readQuote']
    runtime?: boolean
    decision?: () => Record<string, unknown>
    interrupt?: number
    progress?: (signal: AbortSignal) => Deliver['progress']
  } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), 'egri-private-'))
  const key = secret()
  const sent: string[] = []
  const prompts: string[] = []
  const queries: number[] = []
  let read: ReadPrivate = async () => []
  let session = ''
  async function start() {
    const store = new Store(join(directory, 'test.sqlite'), key)
    const hub = new Hub(store)
    hub.personalMemory = !!options.decision
    hub.personal = async (job, signal) => {
      const input = JSON.parse(job.prompt)
      const text = input.question ?? input.at(-1).content
      prompts.push(text)
      if (options.runtime) {
        if (text === '检查最新提交') {
          assert.equal(job.schedule, undefined)
          assert.equal(job.idleOnly, true)
        } else if (job.schedule) {
          const turn = job.schedule
          const current = store.sessions.get(session)!
          for (const e of [
            { ...event('test'), group: true },
            { ...event('test'), sender: 'member' },
            { ...event('test'), root: 'topic' },
          ])
            assert.equal(hub.native?.botSchedules.forTurn(current, text, signal, e), undefined)
          if (text === '取消定时任务') {
            const list = JSON.parse(turn.call({ action: 'list' }).text)
            turn.call({ action: 'cancel', id: list.tasks[0].id, quote: text })
          } else turn.call({ action: 'create', cron: '0 10 * * *', text: '检查最新提交', quote: text })
        }
      }
      if (prompts.length <= (options.interrupt ?? 0)) {
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        )
        return { error: 'interrupted' }
      }
      const answer = '答 ' + text
      return { answer, assistantCalls: options.decision ? { egri_memory: options.decision() } : undefined }
    }
    if (!session) {
      const user = store.accounts.get('admin')!
      user.ids.feishu = 'owner'
      store.accounts.put(user)
      const bot = hub.saveBot(user, {
        id: '',
        name: '助手',
        enabled: true,
        backend: 'personal',
        users: [],
        rules: [],
        skills: [],
        prompt: '',
      })
      const s = hub.create(user, { bot: bot.id })
      s.inbox = 'feishu'
      hub.bind(s, { platform: 'feishu', chat: 'private' })
      session = s.id
      const sealed = new PlatformStorage(directory).seal('feishu', { identity: 'local', secret: secret() })
      new Records<SavedConnection>(store.db, 'platform_connections').put({
        id: 'feishu',
        enabled: true,
        bot: bot.id,
        revision: 'test',
        sealed,
      })
    }
    let receive!: Parameters<Connector>[2], status!: Parameters<Connector>[3]
    const open: Connector = async (_p, _c, consume, change, signal) => {
      receive = consume
      status = change
      status('online')
      const send: Deliver = async (to, text, uuid, reply) => {
        assert.deepEqual(to, { platform: 'feishu', chat: 'private' })
        if (options.sendReply) await options.sendReply(to, text, uuid, reply)
        sent.push(text)
      }
      send.progress = options.progress?.(signal)
      send.readQuote = options.readQuote
      send.readPrivate = (address, since, until) => {
        queries.push(since)
        return read(address, since, until)
      }
      return send
    }
    const runtime = options.runtime ? new Runtime(store, { roots: [], files: {} }) : undefined
    const app = appFor(hub, { runtime, connections: { directory, open } })
    await app.ready()
    await until(() => hub.platforms.feishu === 'online')
    return {
      runtime,
      app,
      hub,
      store,
      receive,
      status,
      pending: () => store.db.prepare('select count(*) n from feishu_inbox').get()!.n,
      close: async () => {
        await app.close()
        store.db.close()
      },
    }
  }
  let live = await start()
  t.after(async () => {
    await live.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return {
    ...live,
    session,
    prompts,
    sent,
    queries,
    read: (fn: ReadPrivate) => {
      read = fn
    },
    restart: async () => {
      await live.close()
      live = await start()
      return live
    },
  }
}

function captureReports(hub: Hub) {
  const cards: { owner: string; text: string; uuid?: string }[] = []
  hub.topicPort = () =>
    hub.platforms.feishu !== 'online'
      ? undefined
      : ({
          ownerReport: async (owner: string, text: string, uuid?: string) => {
            cards.push({ owner, text, uuid })
          },
          start: async () => {
            throw Error('不应新建话题')
          },
          reply: async () => {
            throw Error('不应回复话题')
          },
        } satisfies TopicPort)
  return cards
}
for (const memory of [false, true])
  test('本人私聊仅按绑定账号发送独立配置卡，去重且不入历史，记忆 ' + memory, async (t) => {
    const f = await fixture(t)
    const cards = captureReports(f.hub)
    f.hub.personalMemory = memory
    let calls = 0
    f.hub.personal = async (job) => {
      calls++
      assert.equal(job.idleOnly, true)
      assert.ok(job.assistantTools?.includes('egri_privacy'))
      return { assistantCalls: { egri_privacy: { query: 'configuration' } } }
    }
    const msg = { ...event('config'), text: 'What powers this conversation?' }
    f.receive(msg)
    await until(() => f.store.history(f.session).at(-1)?.delivery?.state === 'sent')
    f.receive(msg)
    await until(() => !f.pending())
    assert.equal(calls, 1)
    assert.equal(cards.length, 1)
    assert.equal(cards[0].owner, 'owner')
    assert.match(cards[0].text, /请求模型/)
    assert.match(cards[0].text, memory ? /私聊记忆　自动/ : /私聊记忆　关闭/)
    assert.ok(cards[0].uuid)
    assert.deepEqual(f.sent, [])
    const history = f.store.history(f.session)
    assert.equal(history[0].memory, undefined)
    assert.doesNotMatch(JSON.stringify(history), /请求模型|Claude Code|egriPrivacy/)
    assert.doesNotMatch(
      f.hub.view(f.store.accounts.get('admin')!, f.session).messages.at(-1)!.body,
      /请求模型/,
    )
  })

test('自然语言查询活动仅实时私聊发卡，不经通用队列、不含其他消息、不给模型回看', async (t) => {
  const f = await fixture(t)
  f.hub.personalMemory = true
  const cards = captureReports(f.hub)
  const jobs: string[] = []
  f.hub.personal = async (job) => {
    jobs.push(job.prompt)
    return jobs.length === 1
      ? { assistantCalls: { egri_privacy: { query: 'activity' } } }
      : { answer: '正常' }
  }
  const msg = event('你上个班次都接了哪些活儿')
  f.receive(msg)
  await until(() => f.store.history(f.session).at(-1)?.delivery?.state === 'sent')
  f.receive(msg)
  assert.equal(cards.length, 1)
  assert.equal(cards[0].owner, 'owner')
  assert.match(cards[0].text, /暂无咨询记录/)
  assert.equal(jobs.length, 1)
  assert.deepEqual(f.sent, [])
  assert.deepEqual(f.hub.outbox!.pending(), [])
  assert.doesNotMatch(JSON.stringify(f.store.history(f.session)), /管理员私密|最近 24 小时|egriPrivacy/)
  f.receive(event('换个话题'))
  await until(() => f.sent.length === 1)
  assert.equal(jobs.length, 2)
  assert.doesNotMatch(jobs[1], /上个班次|管理员私密|临时展示|egriPrivacy/)
})
test('离线补收与断线前未完成的活动查询都不补发私密卡', async (t) => {
  const f = await fixture(t)
  const cards = captureReports(f.hub)
  let release!: () => void
  let calls = 0
  f.hub.personal = async () => {
    if (++calls === 1)
      await new Promise<void>((r) => {
        release = r
      })
    return { assistantCalls: { egri_privacy: { query: 'activity' } } }
  }
  f.receive(event('在线'))
  await until(() => !!release)
  f.status('connecting')
  await sleep(10)
  const missed = event('离线')
  f.read(async () => [missed])
  await sleep(10)
  f.status('online')
  release()
  await until(() => calls === 2 && !f.store.sessions.get(f.session)?.job)
  assert.equal(cards.length, 0)
  assert.doesNotMatch(JSON.stringify(f.sent), /最近 24 小时|egriPrivacy/)
  assert.ok(f.store.history(f.session).every((m) => !m.ownerActivity))
})

test('本人配置卡离线时只排队回执，换绑后不得补发到任何账号', async (t) => {
  const f = await fixture(t)
  const cards = captureReports(f.hub)
  f.hub.personal = async () => {
    f.status('connecting')
    return { assistantCalls: { egri_privacy: { query: 'configuration' } } }
  }
  f.receive(event('config-offline'))
  await until(() => !!f.hub.outbox?.pending().length)
  const jobs = f.hub.outbox!.pending()
  assert.ok(jobs[0].kind === 'reply' && jobs[0].ownerConfig)
  assert.doesNotMatch(JSON.stringify(jobs), /请求模型|Claude Code|egriPrivacy/)
  const owner = f.store.accounts.get('admin')!
  owner.ids.feishu = 'other'
  f.store.accounts.put(owner)
  f.status('online')
  await until(() => !f.hub.outbox?.pending().length)
  assert.deepEqual(cards, [])
  assert.deepEqual(f.sent, [])
})

const link = 'https://git.example.invalid/team/demo/merge_requests/19'
for (const memory of [false, true])
  test('仅本人普通私聊获取本轮只读能力，换绑立即失效，记忆 ' + memory, async (t) => {
    const f = await fixture(t, { runtime: true, decision: memory ? () => ({ action: 'keep' }) : undefined })
    f.hub.personalRoots = ['/project']
    const question = '请查询环境 ID 12345678901234567890abcd'
    let captured: import('../server/assistant-reads.ts').ReadAccess | undefined
    let finish!: () => void
    f.hub.personal = async (job) => {
      captured = job.readAccess
      await new Promise<void>((r) => {
        finish = r
      })
      return { answer: '完成' }
    }
    f.receive({ ...event('owner-check'), text: question })
    await until(() => !!finish)
    try {
      assert.equal(captured?.question, question)
      assert.deepEqual(captured?.roots, ['/project'])
      assert.equal(captured?.valid(), true)
      const owner = f.store.accounts.get('admin')!
      owner.ids.feishu = 'other'
      f.store.accounts.put(owner)
      assert.equal(captured?.valid(), false)
    } finally {
      finish()
    }
  })
const mr = { repo: 'team/demo', number: 19 }
function diff({ repo, number }: MergeRequest) {
  return {
    repository: { path: repo },
    merge_request: { Number: number },
    version: { Number: 3, SourceCommitId: '1'.repeat(40) },
    range: { to: '1'.repeat(40) },
    files: [
      { Path: 'test.ts', RawPatch: '@@ -1 +1 @@\n+privatePatch\n+password=do_not_disclose' },
      { Path: '.env', RawPatch: '+HIDDEN' },
      { Path: 'public.ts', FromPath: 'secrets.key', RawPatch: '+HIDDEN' },
      { Path: 'huge.ts', Truncated: true, RawPatch: '+HIDDEN' },
      { Path: 'example.png', IsBinary: true, RawPatch: '+HIDDEN' },
    ],
  }
}

test('仅接受直接 MR 链接，去重并验证版本，屏蔽凭据、私密路径、截断及二进制内容', () => {
  assert.deepEqual(reviewLinks(link + '?a=b\n' + link + '/change#abc'), [mr])
  for (const url of [
    link + 'x',
    link.replace('team', '..'),
    link.replace('team', '-R'),
    link.replace('invalid/', 'invalid.evil/'),
    link.replace('team', '%2e'),
    'https://example.invalid/?url=' + link,
  ])
    assert.deepEqual(reviewLinks(url), [])
  const material = reviewMaterial(mr, diff(mr), 1000)
  assert.equal(material.patches.length, 1)
  assert.equal(material.filtered, 1)
  assert.doesNotMatch(JSON.stringify(material), /HIDDEN|do_not_disclose/)
  assert.equal(reviewMaterial(mr, diff(mr), 5).patches.length, 0)
  assert.throws(() => reviewMaterial(mr, { ...diff(mr), range: { to: '0'.repeat(40) } }, 1000))
  assert.throws(() => reviewMaterial(mr, diff({ ...mr, number: 20 }), 1000))
})

test('本人普通私聊一条消息评审多个 MR，读失败单独说明，隔离定时、长期记忆与上下文', async (t) => {
  const f = await fixture(t, { runtime: true })
  const reads: number[] = []
  const bot = f.hub.platformBots.feishu!
  f.store.memory.add(bot, 'admin', 'project', 'PRIVATE_MEMORY', 'manual')
  f.hub.personalMemory = true
  f.hub.readMergeRequest = async (target) => {
    reads.push(target.number)
    if (target.number === 21) throw Error('PRIVATE_CLI_ERROR')
    return diff(target)
  }
  const jobs: Parameters<NonNullable<typeof f.hub.personal>>[0][] = []
  f.hub.personal = async (job) => {
    jobs.push(job)
    return { answer: JSON.stringify({ answer: 'review_result', memory: { action: 'keep', used: [] } }) }
  }
  const question = event(
    [
      link,
      link + '/change',
      link.replace('19', '20') + '/change',
      link.replace('19', '21'),
      '帮忙 review 一下',
    ].join('\n'),
  )
  f.receive(question)
  f.receive(question)
  await until(() => f.sent.length === 1)
  assert.deepEqual(reads, [19, 20, 21])
  assert.equal(jobs.length, 1)
  assert.equal(jobs[0].agent, 'claude')
  assert.equal(jobs[0].mrReview, true)
  assert.equal(jobs[0].schedule, undefined)
  assert.equal(jobs[0].project, undefined)
  assert.equal(JSON.parse(jobs[0].prompt).reviews.length, 2)
  assert.match(jobs[0].prompt, /privatePatch/)
  assert.doesNotMatch(
    jobs[0].prompt,
    /PRIVATE_MEMORY|PRIVATE_CLI_ERROR|HIDDEN|do_not_disclose|egri_schedule/,
  )
  assert.match(f.sent[0], /demo!19.*1\/5/)
  assert.match(f.sent[0], /demo!21.*未能读取/)
  assert.match(f.sent[0], /review_result/)
  assert.doesNotMatch(f.sent[0], /PRIVATE_CLI_ERROR|"memory"/)
  assert.equal(f.store.ledger.report('*').rows.length, 1)
  assert.equal(
    f.store.history(f.session).every((m) => m.mrReview && !m.memory),
    true,
  )
  assert.doesNotMatch(JSON.stringify(f.store.history(f.session)), /privatePatch/)
  f.receive(event('普通提问'))
  await until(() => jobs.length === 2)
  assert.doesNotMatch(jobs[1].prompt, /privatePatch|merge_requests|review_result/)
})

test('群、非本人、话题、引用不能授予 MR 权限，读取期间换绑则不把差异交给模型', async (t) => {
  const f = await fixture(t)
  for (const untrusted of [
    { group: true },
    { sender: 'member' },
    { threadId: 'topic' },
    { parent: 'quote' },
    { mention: true },
    { imageKeys: ['abc'] },
    { addressed: true },
  ])
    assert.equal(ownerReviewEvent(f.hub, { ...event(link), ...untrusted }), false)
  let reads = 0
  f.hub.readMergeRequest = async (target) => {
    reads++
    const owner = f.store.accounts.get('admin')!
    owner.ids.feishu = 'other'
    f.store.accounts.put(owner)
    return diff(target)
  }
  f.receive(event(link))
  await until(() => reads > 0 && !f.store.sessions.get(f.session)?.job)
  assert.equal(f.prompts.length, 0)
  assert.deepEqual(f.sent, [])
})

test('失败评审只能由本人重试，核对飞书私聊原文并防重复，不接受传入链接或收件人', async (t) => {
  const f = await fixture(t)
  const request = event(link)
  f.hub.accept(request)
  const originalTime = Date.now() - 3600000
  f.store.add(f.session, { role: 'user', source: 'feishu', body: link, time: originalTime })
  f.store.add(f.session, { role: 'error', source: 'feishu', body: '首次失败', time: originalTime + 5000 })
  f.store.add(f.session, { role: 'user', source: 'feishu', body: link })
  const { id: failed } = f.store.add(f.session, { role: 'error', source: 'feishu', body: '旧错误' })
  f.store.sessions.put({ ...f.store.sessions.get(f.session)!, status: 'failed' })
  const cookies = { egri: f.store.ticket('admin') }
  const retry = (extra = {}, auth = true) =>
    f.app.inject({
      method: 'POST',
      url: '/api/recovery/mr',
      cookies: auth ? cookies : undefined,
      payload: { failed, ...extra },
    })
  assert.equal((await retry({}, false)).statusCode, 401)
  assert.equal((await retry({ chat: 'group' })).statusCode, 400)
  f.read(async () => [{ ...request, sender: 'member' }])
  assert.equal((await retry()).statusCode, 409)
  f.read(async (_address, since, until) =>
    since <= originalTime && originalTime <= until ? [request] : [],
  )
  f.hub.readMergeRequest = async (target) => diff(target)
  const attempts = await Promise.all([retry(), retry()])
  assert.deepEqual(attempts.map((a) => a.statusCode).sort(), [200, 409])
  await until(() => f.sent.length === 1)
  assert.equal(f.prompts.length, 1)
  assert.match(f.sent[0], /MR 评审/)
  assert.equal((await retry()).statusCode, 409)
})

test('本人机器人私聊对话创建定时任务，去重、重启、执行、取消和身份隔离', async (t) => {
  const f = await fixture(t, { runtime: true })
  const task = { ...event('schedule'), text: '每天10点帮我检查最新提交' }
  f.receive(task)
  f.receive(task)
  await until(() => f.sent.length === 1)
  assert.match(f.sent[0], /已创建定时任务/)
  assert.deepEqual(f.prompts, [task.text])
  const live = await f.restart()
  const count = () => live.store.db.prepare('SELECT count(*) n FROM runtime_schedules').get()!.n
  assert.equal(count(), 1)
  live.store.db.prepare("UPDATE runtime_schedules SET json=json_set(json,'$.next',?)").run(Date.now() - 10)
  await live.runtime!.schedules.tick()
  await until(() => f.sent.length === 2)
  assert.deepEqual(f.prompts, [task.text, '检查最新提交'])
  assert.equal(f.sent[1], '答 检查最新提交')
  await live.runtime!.schedules.tick()
  assert.equal(f.prompts.length, 2)
  live.receive({ ...event('cancel'), text: '取消定时任务' })
  await until(() => f.sent.length === 3)
  assert.match(f.sent[2], /已取消定时任务/)
  assert.equal(count(), 0)
})

test('飞书确认之前落库，确认后还未进会话就断线重启，补查和实时重投只运行一次', async (t) => {
  const f = await fixture(t)
  assert.equal(f.queries.length, 0)
  await sleep(5)
  const e = event('问题')
  f.receive(e)
  f.status('connecting')
  assert.equal(f.pending(), 1)
  assert.deepEqual(f.prompts, [])
  f.read(async () => [e])
  const next = await f.restart()
  next.receive(e)
  await until(() => f.sent.length === 1)
  assert.equal(next.pending(), 0)
  assert.equal(f.queries.length, 1)
  next.receive(e)
  await sleep(15)
  assert.deepEqual(f.prompts, ['问题'])
  assert.deepEqual(f.sent, ['答 问题'])
  assert.equal(next.store.history(f.session).length, 2)
})

test('断线期间只从本人已有私聊补齐缺口，先处理早到的消息，重连重复不多发', async (t) => {
  const f = await fixture(t)
  f.status('connecting')
  await sleep(5)
  const missed = event('离线')
  await sleep(5)
  const fresh = event('在线')
  f.read(async (a, since, until) => {
    assert.equal(a.chat, 'private')
    assert.equal(a.sender, 'owner')
    assert.ok(since <= missed.created! && missed.created! <= until)
    await sleep(15)
    return [missed, missed, fresh]
  })
  f.status('online')
  f.receive(fresh)
  await until(() => f.sent.length === 2)
  f.status('connecting')
  f.status('online')
  await sleep(50)
  assert.deepEqual(f.prompts, ['离线', '在线'])
  assert.deepEqual(f.sent, ['答 离线', '答 在线'])
})

test('失效连接返回的补查结果和已解绑的待处理私聊不会投给其他会话', async (t) => {
  const f = await fixture(t)
  f.status('connecting')
  await sleep(5)
  let resolve!: (events: Source[]) => void
  const stale = new Promise<Source[]>((done) => {
    resolve = done
  })
  f.read(() => stale)
  f.status('online')
  f.receive(event('已排队'))
  assert.equal(f.pending(), 1)
  f.status('connecting')
  resolve([event('旧连接')])
  f.hub.update(f.store.sessions.get(f.session)!, { unlink: 'feishu' })
  f.status('online')
  await until(() => f.pending() === 0)
  assert.deepEqual(f.sent, [])
  assert.deepEqual(f.prompts, [])
  assert.equal(f.store.db.prepare('select count(*) n from received').get()!.n, 1)
})

test('落库失败时撤销去重，飞书可以安全重投', async (t) => {
  const f = await fixture(t)
  f.store.db.exec("CREATE TRIGGER full BEFORE INSERT ON feishu_inbox BEGIN SELECT RAISE(ABORT,'full'); END")
  const e = event('重投')
  assert.throws(() => f.receive(e), /full/)
  assert.equal(f.store.db.prepare('select count(*) n from received').get()!.n, 0)
  f.store.db.exec('DROP TRIGGER full')
  f.receive(e)
  await until(() => f.sent.length === 1)
  assert.deepEqual(f.prompts, ['重投'])
})

test('历史补查拒绝群、其他人、开发话题、指令、撤回、编辑、图片和窗口之外的消息', async () => {
  const sender = { id_type: 'open_id', sender_type: 'user', id: 'owner' }
  const good = {
    chat_id: 'private',
    chat_type: 'p2p',
    sender,
    create_time: '10100',
    msg_type: 'text',
    body: { content: JSON.stringify({ text: '问题' }) },
  }
  const post = (cell: object) => ({
    msg_type: 'post',
    body: { content: JSON.stringify({ title: '', content: [[{ tag: 'text', text: '粘贴问题' }, cell]] }) },
  })
  const other = [
    post({ tag: 'img', image_key: 'pic' }),
    post({ tag: 'at', user_id: 'other' }),
    {
      msg_type: 'post',
      body: { content: JSON.stringify({ content: [[{ tag: 'text', text: ' !approve demo' }]] }) },
    },
    { chat_id: 'other' },
    { chat_type: 'group' },
    { chat_type: undefined },
    { sender: { ...sender, id: 'stranger' } },
    { sender: { ...sender, sender_type: 'app' } },
    { root_id: 'dev' },
    { parent_id: 'quoted' },
    { thread_id: 'thread' },
    { body: { content: '{"text":"  !approve test"}' } },
    { deleted: true },
    { updated: true },
    { msg_type: 'image' },
    { create_time: '9999' },
    { create_time: '11001' },
  ]
  const reader = privateHistory(
    {
      async list(req) {
        assert.equal(req!.params.container_id, 'private')
        assert.equal(req!.params.page_size, 50)
        return {
          code: 0,
          data: {
            items: [
              { ...good, message_id: 'later', create_time: '10500' },
              { ...good, ...post({ tag: 'text', text: '续' }), message_id: 'pasted', create_time: '10300' },
              ...other.map((extra, i) => ({ ...good, ...extra, message_id: 'bad' + i })),
              { ...good, message_id: 'first' },
            ],
          },
        }
      },
    },
    new AbortController().signal,
  )
  assert.deepEqual(
    (await reader({ sender: 'owner', chat: 'private' }, 10000, 11000)).map((e) => e.id),
    ['first', 'pasted', 'later'],
  )
  const withReferences = await reader({ sender: 'owner', chat: 'private', quotes: true }, 10000, 11000)
  assert.deepEqual(withReferences.flatMap((e) => [e.root, e.parent].filter(Boolean)).sort(), [
    'dev',
    'quoted',
  ])
  assert.equal(
    withReferences.some((e) => e.threadId),
    false,
  )
})

test('私聊补查遇到网络抖动可重试，期间实时消息照常处理且去重', async (t) => {
  const f = await fixture(t)
  f.status('connecting')
  await sleep(5)
  const live = event('实时')
  let calls = 0
  f.read(async () => {
    if (!calls++) throw Object.assign(Error('failed'), { code: 'ECONNRESET' })
    return [live, event('补齐')]
  })
  f.status('online')
  f.receive(live)
  await until(() => f.sent.length === 2)
  assert.equal(calls, 2)
  assert.deepEqual(f.prompts, ['实时', '补齐'])
})

test('管理员断开应用后立即清除入站正文和检查点，不在重启后触发', async (t) => {
  const f = await fixture(t)
  f.receive(event('未交给模型'))
  assert.equal(f.pending(), 1)
  f.status('connecting')
  const check = () => f.store.db.prepare('select count(*) n from feishu_checkpoint').get()!.n
  assert.equal(check(), 1)
  const response = await f.app.inject({
    method: 'POST',
    url: '/api/platform',
    cookies: { egri: f.store.ticket('admin') },
    payload: { op: 'disconnect', platform: 'feishu', revision: 'test' },
  })
  assert.equal(response.statusCode, 200)
  assert.equal(f.pending(), 0)
  assert.equal(check(), 0)
  assert.deepEqual(f.prompts, [])
})

test('私聊定时工具已提交但模型未返回时重启，只补回执，不再调用模型或重复建任务', async (t) => {
  const f = await fixture(t, { runtime: true, interrupt: 1 })
  const question = event('每天10点检查最新提交')
  f.receive(question)
  await until(() => f.prompts.length === 1)
  const original = f.store.db.prepare('SELECT id FROM runtime_schedules').all()
  assert.equal(original.length, 1)
  const live = await f.restart()
  live.receive(question)
  await until(() => f.sent.length === 1)
  assert.match(f.sent[0], /^已创建定时任务/)
  assert.deepEqual(f.prompts, [question.text])
  assert.deepEqual(live.store.db.prepare('SELECT id FROM runtime_schedules').all(), original)
})

test('只读私聊执行中重启沿用原问题，实时重投、历史补查和再次重启不重复答复', async (t) => {
  const f = await fixture(t, { interrupt: 1 })
  const question = event('断点')
  f.receive(question)
  await until(() => f.prompts.length === 1)
  const original = f.store.sessions.get(f.session)!
  assert.equal(original.status, 'running')
  assert.ok(original.privateTurn?.question)
  assert.equal('privateTurn' in summary(original), false)
  f.read(async () => [question])
  const next = await f.restart()
  next.receive(question)
  next.status('connecting')
  next.status('online')
  await until(() => f.sent.length === 1)
  const messages = next.store.history(f.session)
  assert.equal(messages[0].id, original.privateTurn.question)
  assert.deepEqual(
    messages.map((m) => m.role),
    ['user', 'assistant'],
  )
  assert.equal(next.store.sessions.get(f.session)?.privateTurn, undefined)
  const final = await f.restart()
  final.receive(question)
  await sleep(30)
  assert.deepEqual(f.prompts, ['断点', '断点'])
  assert.deepEqual(f.sent, ['答 断点'])
})

test('执行中断时后续消息留在队列，恢复原问题后顺序处理', async (t) => {
  const f = await fixture(t, { interrupt: 1 })
  f.receive(event('问题一'))
  await until(() => f.prompts.length === 1)
  f.receive(event('问题二'))
  assert.equal(f.pending(), 1)
  await f.restart()
  await until(() => f.sent.length === 2)
  assert.deepEqual(f.sent, ['答 问题一', '答 问题二'])
})

test('重启时沿用已确认的原进度卡，仅编辑一次终稿', async (t) => {
  const calls: string[] = []
  const f = await fixture(t, {
    interrupt: 1,
    progress: (signal) =>
      feishuMessages(
        {
          async create(req) {
            assert.ok(req!.data.uuid)
            calls.push('create')
            return { code: 0, data: { message_id: 'card-id' } }
          },
          async patch(req) {
            assert.equal(req!.path.message_id, 'card-id')
            if (req!.data.content.includes('答 原卡')) calls.push('final')
            return { code: 0 }
          },
          async reply() {
            throw Error('unexpected')
          },
        },
        signal,
      ).progress,
  })
  f.receive(event('原卡'))
  await until(() => f.store.sessions.get(f.session)?.privateTurn?.cardId === 'card-id')
  const next = await f.restart()
  await until(() => next.store.history(f.session).at(-1)?.delivery?.state === 'sent')
  assert.deepEqual(calls, ['create', 'final'])
  assert.deepEqual(f.sent, [])
})

test('重启沿用原处理表情，完成时只替换一次', async (t) => {
  const calls: string[] = []
  const f = await fixture(t, {
    interrupt: 1,
    progress: (signal) =>
      feishuMessages(
        {
          async create() {
            throw Error('unexpected')
          },
          async patch() {
            throw Error('unexpected')
          },
          async reply() {
            throw Error('unexpected')
          },
        },
        signal,
        {
          async create(req) {
            calls.push(req!.data.reaction_type.emoji_type)
            return { data: { reaction_id: 'original' } }
          },
          async delete(req) {
            calls.push('remove ' + req!.path.reaction_id)
            return { code: 0 }
          },
        },
      ).progress,
  })
  f.receive(event('表情'))
  await until(() => f.store.sessions.get(f.session)?.privateTurn?.reactionId === 'original')
  await f.restart()
  await until(() => calls.includes('DONE'))
  assert.deepEqual(calls, ['GoGoGo', 'remove original', 'DONE'])
  assert.deepEqual(f.sent, ['答 表情'])
})

for (const action of ['stop', 'pause', 'changed', 'expired', 'superseded', 'limit', 'unlinked'] as const) {
  test('私聊中途重启拒绝继续 ' + action, async (t) => {
    const f = await fixture(t, { interrupt: 1 })
    const question = event(action)
    f.receive(question)
    await until(() => f.prompts.length === 1)
    const s = f.store.sessions.get(f.session)!
    const bot = f.store.bots.get(s.bot!)!
    if (action === 'stop') f.hub.stop(s)
    if (action === 'pause') f.store.bots.put({ ...bot, policy: 'paused' })
    if (action === 'changed') f.store.bots.put({ ...bot, prompt: 'new' })
    if (action === 'expired') {
      s.privateTurn!.started -= 601000
      f.store.sessions.put(s)
    }
    if (action === 'superseded') f.store.add(s.id, { role: 'user', body: 'different' })
    if (action === 'limit') {
      s.privateTurn!.restarts = 2
      f.store.sessions.put(s)
    }
    if (action === 'unlinked') f.hub.update(s, { unlink: 'feishu' })
    const next = await f.restart()
    next.hub.tick()
    next.receive(question)
    await sleep(30)
    assert.deepEqual(f.sent, [])
    assert.deepEqual(f.prompts, [action])
    assert.equal(next.store.sessions.get(f.session)?.job, undefined)
  })
}

test('恢复后按飞书消息 ID 去重，不吞掉稍后同文的另一次提问', async (t) => {
  const f = await fixture(t, { interrupt: 1 })
  const original = event('相同问题')
  const repeat = { ...original, id: 'second' }
  f.receive(original)
  await until(() => f.prompts.length === 1)
  f.read(async () => [original])
  const next = await f.restart()
  await until(() => f.sent.length === 1)
  next.receive(original)
  next.receive(repeat)
  next.receive(repeat)
  await until(() => f.sent.length === 2)
  assert.deepEqual(f.sent, ['答 相同问题', '答 相同问题'])
  assert.deepEqual(
    next.store.history(f.session).map((m) => m.role),
    ['user', 'assistant', 'user', 'assistant'],
  )
  assert.equal(next.store.db.prepare('select count(*) n from received').get()!.n, 2)
  assert.equal(next.pending(), 0)
})

test('真实收件箱恢复时合并调用中断不写入，重启后只提交一次记忆决策和答复', async (t) => {
  let calls = 0
  const text = '每周五安排组内分享'
  const f = await fixture(t, {
    interrupt: 1,
    decision: () => {
      calls++
      return { action: 'add', used: [], kind: 'task', text, evidence: text }
    },
  })
  const e = event(text)
  f.receive(e)
  await until(() => f.prompts.length === 1)
  const bot = f.store.sessions.get(f.session)!.bot!
  const before = f.store.memory.list(bot, 'admin')
  assert.equal(before.length, 0)
  const next = await f.restart()
  next.receive(e)
  await until(() => f.sent.length === 1)
  assert.equal(calls, 1)
  assert.equal(f.prompts.length, 2)
  assert.deepEqual(
    next.store.memory.list(bot, 'admin').map((m) => m.text),
    [text],
  )
  assert.deepEqual(f.sent, ['答 ' + text])
  assert.equal(next.store.history(f.session).length, 2)
})

test('离线历史跨页去重并按发送顺序返回，分页异常不假装查完', async () => {
  let repeat = false
  const reader = privateHistory(
    {
      async list(req) {
        const token = req!.params.page_token
        const items = Array.from({ length: 50 }, (_, i) => {
          const id = String((token ? 51 : 100) - i)
          return {
            chat_id: 'private',
            chat_type: 'p2p',
            message_id: id,
            create_time: id,
            sender: { id_type: 'open_id', sender_type: 'user', id: 'owner' },
            msg_type: 'text',
            body: { content: '{"text":"test"}' },
          }
        })
        return { code: 0, data: { items, has_more: !token || repeat, page_token: 'p2' } }
      },
    },
    new AbortController().signal,
  )
  const query = () => reader({ chat: 'private', sender: 'owner' }, 1, 101)
  const rows = await query()
  assert.deepEqual(
    rows.map((e) => Number(e.id)),
    Array.from({ length: 99 }, (_, i) => i + 2),
  )
  repeat = true
  await assert.rejects(query(), /分页/)
})

test('本人图文私聊不启用自动重放，仍使用个人助手的无进展时限', async (t) => {
  const f = await fixture(t, { runtime: true })
  const bot = f.store.bots.get(f.store.sessions.get(f.session)!.bot!)!
  const bytes = readFileSync(new URL('../public/app-192.png', import.meta.url))
  f.hub.readImages = async () => [{ mime: 'image/png', bytes }]
  const seen: unknown[] = []
  f.hub.personal = async (job) => {
    seen.push({
      idle: job.idleOnly,
      minutes: job.timing?.idleMinutes,
      images: job.images?.length,
      replay: !!f.store.sessions.get(f.session)?.privateTurn,
      dispatch: !!job.readAccess?.dispatch,
    })
    return { answer: '已核对图片' }
  }
  for (const [index, minutes] of [30, 39].entries()) {
    if (index) f.store.bots.put({ ...bot, assistantLimits: { ...assistantDefaults, idleMinutes: minutes } })
    const message = { ...event('image-' + minutes), text: '看图排查', imageKeys: ['picture'] }
    f.receive(message)
    await until(() => f.sent.length === index + 1)
    assert.deepEqual(seen.at(-1), {
      idle: true,
      minutes,
      images: 1,
      replay: false,
      dispatch: false,
    })
    assert.match(f.sent.at(-1)!, /已核对图片/)
  }
})

test('离线十五分钟和图片仅本人可逐条恢复，重复确认及重投不重复执行', async (t) => {
  const f = await fixture(t)
  const old = { ...event('十五分钟'), created: Date.now() - 900000 }
  const photo = { ...event('图片'), imageKeys: ['image'] }
  f.status('connecting')
  f.store.db.exec(
    "UPDATE feishu_checkpoint SET json=json_set(json,'$.since'," + (Date.now() - 1000000) + ')',
  )
  f.read(async (a, since) => {
    assert.ok(since < old.created)
    assert.ok(a.images)
    return [old, photo]
  })
  f.status('online')
  await until(() => f.pending() === 2)
  const cookies = { egri: f.store.ticket('admin') }
  const url = '/api/recovery'
  assert.equal((await f.app.inject({ url })).statusCode, 401)
  const entries = (await f.app.inject({ url, cookies })).json().entries
  assert.equal(entries.length, 2)
  assert.equal(entries[1].images, 1)
  const choose = (key: string, allow: boolean) =>
    f.app.inject({ method: 'POST', url, cookies, payload: { key, allow } })
  assert.equal(f.prompts.length, 0)
  assert.equal((await choose(entries[1].key, false)).statusCode, 200)
  assert.equal((await choose(entries[0].key, true)).statusCode, 200)
  assert.equal((await choose(entries[0].key, true)).statusCode, 409)
  f.receive(old)
  await until(() => f.sent.length === 1)
  assert.deepEqual(f.prompts, ['十五分钟'])
})

test('本人多层引用跨重启可续问，重复投递只回答一次，不把引用当作定时指令或 MR 授权', async (t) => {
  const f = await fixture(t, { runtime: true })
  f.receive(event('第一问'))
  await until(() => f.sent.length === 1)
  const next = await f.restart()
  next.hub.personalRoots = []
  const received: string[] = []
  next.hub.personal = async (job) => {
    received.push(job.readAccess?.question ?? '')
    assert.equal(job.schedule, undefined)
    assert.equal(job.mrReview, undefined)
    return { answer: '收到' }
  }
  const quote = { ...event('第二问'), root: '第一问', parent: '第一问' }
  next.receive(quote)
  next.receive(quote)
  await until(() => f.sent.length === 2)
  next.receive({ ...event('追问'), root: '第一问', parent: '第二问' })
  await until(() => f.sent.length === 3)
  assert.deepEqual(received, ['第二问', '追问'])
})
test('普通富文本回执绑定本人私聊，重启后引用无需从飞书还原原始 Markdown', async (t) => {
  const messages: string[] = []
  const attempts: string[] = []
  const refs: string[] = []
  const f = await fixture(t, {
    sendReply: feishuMessages(
      {
        async create(req) {
          const { uuid, content, msg_type } = req!.data
          assert.ok(uuid)
          attempts.push(uuid)
          if (attempts.length === 1) throw Error('timeout')
          if (msg_type === 'post') messages.push(JSON.parse(content).zh_cn.content[0][0].text)
          return { code: 0, data: { message_id: 'receipt-' + attempts.length, chat_id: 'private' } }
        },
        async reply() {
          throw Error('unexpected')
        },
        async patch() {
          throw Error('unexpected')
        },
      },
      new AbortController().signal,
    ),
    readQuote: async (_, id) => {
      refs.push(id)
      return undefined
    },
  })
  f.receive(event('**能力列表**'))
  await until(() => f.sent.length === 1)
  assert.deepEqual(messages, ['答 **能力列表**'])
  assert.equal(attempts.length, 2)
  assert.equal(attempts[0], attempts[1])
  const next = await f.restart()
  const follow = { ...event('继续'), parent: 'receipt-2', root: 'receipt-2' }
  next.receive(follow)
  next.receive(follow)
  await until(() => f.sent.length === 2)
  assert.deepEqual(refs, [])
  next.receive({ ...event('其他消息'), root: 'unknown' })
  await until(() => refs.length === 1 && !next.pending())
  assert.deepEqual(refs, ['unknown'])
  assert.deepEqual(f.prompts, ['**能力列表**', '继续'])
})

test('旧私聊卡片与上次追问都要查验，缺失或不符的引用不进入智能体', async (t) => {
  const refs: string[] = []
  const f = await fixture(t, {
    runtime: true,
    readQuote: async (_, id) => {
      refs.push(id)
      return {
        created: Date.now(),
        role: id === 'card' ? 'assistant' : 'user',
        text: id === 'card' ? f.sent[0] : id === 'user' ? '问题' : '不匹配',
      }
    },
  })
  f.receive(event('问题'))
  await until(() => f.sent.length === 1)
  f.receive({ ...event('继续'), root: 'card', parent: 'user' })
  await until(() => f.sent.length === 2)
  assert.deepEqual(refs, ['card', 'user'])
  const next = await f.restart()
  next.receive({ ...event('引用继续'), root: 'card', parent: '继续' })
  await until(() => f.sent.length === 3)
  assert.deepEqual(refs, ['card', 'user'])
  next.receive({ ...event('不能答'), root: 'card', parent: 'bad' })
  next.receive({ ...event('话题不能答'), root: 'card', parent: 'user', threadId: 'thread' })
  await until(() => refs.length > 2 && !next.pending())
  assert.deepEqual(f.prompts, ['问题', '继续', '引用继续'])
})

test('历史引用只接受相同私聊的本人消息或本应用的完成卡片，排除话题、审批和其他身份', async () => {
  const { privateQuote } = await import('../server/feishu-quotes.ts')
  const original = {
    message_id: 'card',
    chat_id: 'private',
    msg_type: 'interactive',
    create_time: String(Date.now()),
    sender: { sender_type: 'app', id_type: 'app_id', id: 'this-app' },
    body: {
      content: JSON.stringify({ title: '已完成 · 23 秒', elements: [[{ tag: 'text', text: '已处理' }]] }),
    },
  }
  const eventWithQuote = { ...event('continue'), root: 'card', parent: 'owner-reply' }
  const read = (extra: object, id = 'card') =>
    privateQuote(
      { get: async () => ({ code: 0, data: { items: [{ ...original, ...extra }] } }) },
      'this-app',
      new AbortController().signal,
    )(eventWithQuote, id)
  assert.equal((await read({}))?.text, '已处理')
  assert.equal(
    (
      await read(
        {
          message_id: 'owner-reply',
          msg_type: 'text',
          root_id: 'card',
          body: { content: '{"text":"追问"}' },
          sender: { sender_type: 'user', id_type: 'open_id', id: 'owner' },
        },
        'owner-reply',
      )
    )?.text,
    '追问',
  )
  for (const bad of [
    { thread_id: 'other' },
    { deleted: true },
    { chat_id: 'other' },
    { message_id: 'other' },
    { root_id: 'other' },
    { sender: { ...original.sender, id: 'another' } },
    { body: { content: '{"title":"工具审批","elements":[]}' } },
  ])
    assert.equal(await read(bad), undefined)
})

test('离线补收与实时引用相遇时只答一次，核验失败不阻塞下一条普通消息', async (t) => {
  const f = await fixture(t, {
    readQuote: async () => {
      throw Error('offline')
    },
  })
  f.receive(event('根消息'))
  await until(() => f.sent.length === 1)
  f.status('connecting')
  await sleep(10)
  const quote = { ...event('离线追问'), root: '根消息', parent: '根消息' }
  f.read(async (address) => {
    assert.equal(address.quotes, true)
    return [quote]
  })
  f.status('online')
  f.receive(quote)
  await until(() => f.sent.length === 2)
  f.receive({ ...event('无法核验'), root: '未知' })
  f.receive(event('继续聊天'))
  await until(() => f.sent.length === 3)
  assert.equal(f.pending(), 1)
  assert.deepEqual(f.prompts, ['根消息', '离线追问', '继续聊天'])
})

test('核验旧引用期间换绑本人账号，已取回的结果不再进入助手', async (t) => {
  let verify!: () => void
  const f = await fixture(t, {
    readQuote: async () => {
      await new Promise<void>((resolve) => {
        verify = resolve
      })
      return { role: 'user', text: '旧问题', created: Date.now() }
    },
  })
  f.receive(event('旧问题'))
  await until(() => f.sent.length === 1)
  f.receive({ ...event('迟到引用'), parent: '旧引用' })
  await until(() => !!verify)
  const owner = f.store.accounts.get('admin')!
  owner.ids.feishu = 'changed'
  f.store.accounts.put(owner)
  verify()
  await until(() => !f.pending())
  assert.deepEqual(f.prompts, ['旧问题'])
})

test('本人私聊逐段更新同一卡片，原卡完成并去重，绝不显示记忆协议', async (t) => {
  const edits: string[] = []
  let creates = 0
  const f = await fixture(t, {
    decision: () => ({ action: 'keep', used: [] }),
    progress: (signal) =>
      feishuMessages(
        {
          async create(req) {
            assert.equal(req!.data.receive_id, 'private')
            assert.ok(req!.data.uuid)
            creates++
            edits.push(req!.data.content)
            return { code: 0, data: { message_id: 'single' } }
          },
          async patch(req) {
            assert.equal(req!.path.message_id, 'single')
            edits.push(req!.data.content)
            return { code: 0 }
          },
          async reply() {
            throw Error('unexpected thread')
          },
        },
        signal,
      ).progress,
  })
  let respond!: (text: string) => void
  let next: ((t: string) => void) | undefined
  let calls = 0
  f.hub.personal = async (job) => {
    calls++
    next = job.onText
    return { answer: await new Promise<string>((resolve) => (respond = resolve)) }
  }
  const e = event('解释流式输出')
  f.receive(e)
  f.receive(e)
  await until(() => !!next)
  next!('{"answer":"第一段正文，飞书进度卡正在接收这些用于演示的内容和文字。')
  await until(() => creates === 1)
  next!('第二段正文，结束。","memory":{"action":"keep","used":[]}}')
  await until(() => edits.some((x) => x.includes('第二段正文')))
  respond('{"answer":"正式答复","memory":{"action":"keep","used":[]}}')
  await until(() => edits.some((x) => x.includes('正式答复')))
  assert.equal(calls, 1)
  assert.equal(creates, 1)
  assert.equal(f.sent.length, 0)
  assert.match(edits.at(-1)!, /已完成/)
  assert.doesNotMatch(edits.join(''), /memory|action|used|answer/)
})

test('私聊定时任务重启后到点，代码和表格分段回到原私聊，每段只发送一次', async (t) => {
  const posts: { text: string; uuid?: string; chat: string; markdown?: boolean }[] = []
  const wire: string[] = []
  const send = feishuMessages(
    {
      async create(req) {
        const { msg_type, content, uuid, receive_id } = req!.data
        if (msg_type === 'post') {
          const cell = JSON.parse(content).zh_cn.content[0][0]
          assert.equal(cell.tag, 'md')
          wire.push(cell.text)
        }
        return { data: { message_id: uuid, chat_id: receive_id } }
      },
      async reply() {
        throw Error('unexpected thread')
      },
      async patch() {
        throw Error('unexpected edit')
      },
    },
    new AbortController().signal,
  )
  const f = await fixture(t, {
    runtime: true,
    sendReply: async (to, text, uuid, reply) => {
      posts.push({ text, uuid, chat: to.chat, markdown: reply?.markdown })
      await send(to, text, uuid, reply)
    },
  })
  f.receive({ ...event('schedule-md'), text: '每天10点帮我检查最新提交' })
  await until(() => f.sent.length === 1)
  assert.match(f.sent[0], /已创建定时任务/)
  posts.length = 0
  wire.length = 0
  const live = await f.restart()
  const code = '    handlers[i](result)\n'.repeat(280)
  const answer =
    '## 检查结果\n\n```ts\n' +
    code +
    '```\n\n| 序号 | 状态 |\n| --- | --- |\n' +
    '| 1 | 已完成 |\n'.repeat(550)
  live.hub.personal = async () => ({ answer })
  live.store.db.prepare("UPDATE runtime_schedules SET json=json_set(json,'$.next',?)").run(Date.now() - 10)
  await live.runtime!.schedules.tick()
  await until(() => posts.length > 1 && !live.hub.outbox!.pending().length)
  await live.runtime!.schedules.tick()
  assert.ok(posts.every((p) => p.chat === 'private' && p.uuid && p.markdown))
  assert.equal(new Set(posts.map((p) => p.uuid)).size, posts.length)
  const parts = posts.map((p) => p.text)
  assert.deepEqual(wire, parts)
  assert.equal(parts[0], '## 检查结果')
  assert.equal(
    parts
      .filter((p) => p.startsWith('```'))
      .map((p) => p.match(/^```ts\n([\s\S]+)\n```$/)?.[1])
      .join(''),
    code.trimEnd(),
  )
  const tables = parts.filter((p) => p.startsWith('|'))
  assert.ok(tables.length >= 2 && tables.every((p) => p.startsWith('| 序号 | 状态 |\n|')))
  assert.equal(tables.join('').match(/已完成/g)?.length, 550)
})
