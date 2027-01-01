import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { personalAssistant } from '../server/assistant.ts'
import { fixture } from './feishu-fixture.ts'
import { limitedModel } from '../shared.ts'

test('普通私聊的代码块与链接不依赖记忆格式，损坏的提议不会进入卡片或触发重发', async (t) => {
  const { hub, store, log, event, advance, complete, history } = fixture(t)
  hub.personalMemory = true
  const msg = event('列出分页示例')
  const answer = '示例\n\n```sh\ncurl "https://api.example.invalid/items?Action=List&Limit=2"\n```'
  await hub.dispatch(msg)
  await advance(500)
  complete({
    answer: JSON.stringify({ answer, memory: { action: 'add', evidence: 'PRIVATE' } }),
    usage: { output: 23 },
  })
  await advance(1)
  await hub.dispatch(msg)
  assert.deepEqual(
    log.map((e) => e.action),
    ['interactive', 'patch'],
  )
  assert.match(log[1].body, /Action=List/)
  assert.doesNotMatch(log[1].body, /PRIVATE|memory|重新提问/)
  assert.equal(history()[1].body, answer)
  assert.equal(history()[1].delivery?.state, 'sent')
  assert.equal(store.db.prepare('SELECT count(*) n FROM private_memory').get()?.n, 0)
  assert.equal(store.ledger.report('*').rows.length, 1)
})

test('普通私聊发 MR 链接，未提供记忆候选且模型只返回正文时仍能在原卡答复', async (t) => {
  const { hub, store, log, event, advance, complete, history } = fixture(t)
  hub.personalMemory = true
  const msg = event(
    'https://example.invalid/merge_requests/1\nhttps://example.invalid/merge_requests/2\n帮忙 review 一下',
  )
  await hub.dispatch(msg)
  await advance(500)
  const reply = '私聊无法打开这些链接，请贴出 diff 或转到对应项目的编程话题。'
  complete({ answer: reply, usage: { output: 56 } })
  await advance(1)
  await hub.dispatch(msg)
  assert.deepEqual(
    log.map((e) => e.action),
    ['interactive', 'patch'],
  )
  assert.match(log[1].body, /已完成.*私聊无法打开/)
  assert.equal(history()[1].body, reply)
  assert.equal(history()[0].memory?.state, 'checked')
  assert.equal(history()[1].delivery?.state, 'sent')
  assert.equal(store.db.prepare('SELECT count(*) n FROM private_memory').get()?.n, 0)
  assert.equal(store.ledger.report('*').rows.length, 1)
})

test('私聊答复无法安全分离时只给通用提示，不泄露原文、记忆流程或触发二次调用', async (t) => {
  const { hub, store, log, event, advance, complete, history } = fixture(t)
  hub.personalMemory = true
  await hub.dispatch(event('帮我看一下这个问题'))
  await advance(500)
  complete({ answer: '{"answer":"PRIVATE_RAW","memory":{"action":"add"', usage: { output: 37 } })
  await advance(1)
  assert.match(log[1].body, /未完成.*没能生成可用的答复/)
  assert.doesNotMatch(JSON.stringify([log, history()]), /PRIVATE_RAW|记忆|格式异常|安全分离/)
  assert.equal(history()[1].delivery?.state, 'notified')
  const rows = store.ledger.report('*').rows
  assert.equal(rows.length, 1)
  assert.equal(rows[0].state, 'failed')
  assert.equal(rows[0].reason, 'format')
  assert.equal(rows[0].output, 37)
})

test('先给文字再附完整 JSON 时仅更新一次原卡，不回显前言或记忆协议', async (t) => {
  const { hub, store, log, event, advance, complete, history } = fixture(t)
  hub.personalMemory = true
  const msg = event('为什么今天有雾？')
  await hub.dispatch(msg)
  await advance(500)
  const answer = '空气冷却后，水汽凝结成小水滴。\n\n能见度随之降低。'
  const json = JSON.stringify({ answer, memory: { action: 'keep', used: [] } })
  complete({ answer: 'PRIVATE_DRAFT\n\n```json\n' + json + '\n```', usage: { output: 41 } })
  await advance(1)
  await hub.dispatch(msg)
  assert.deepEqual(
    log.map((e) => e.action),
    ['interactive', 'patch'],
  )
  assert.equal(history()[1].body, answer)
  assert.equal(history()[1].delivery?.state, 'sent')
  assert.doesNotMatch(log[1].body, /PRIVATE_DRAFT|memory|action|记忆|JSON/)
  const rows = store.ledger.report('*').rows
  assert.equal(rows.length, 1)
  assert.equal(rows[0].state, 'done')
  assert.equal(rows[0].output, 41)
  assert.equal(store.db.prepare('SELECT count(*) n FROM private_memory').get()?.n, 0)
})

test('模型要求查询配置但没有私密投递渠道时仅拒绝，不重试或留下待整理标志', async (t) => {
  const { hub, store, log, event, advance, history, complete } = fixture(t)
  hub.personalMemory = true
  const msg = event('你现在用的是什么模型？')
  await hub.dispatch(msg)
  complete({ answer: '{"egriPrivacy":"configuration"}' })
  await advance(1)
  await hub.dispatch(msg)
  assert.equal(log.length, 1)
  assert.match(log[0].body, /不能提供内部配置/)
  assert.equal(history()[0].memory, undefined)
  assert.equal(history()[1].role, 'assistant')
  assert.equal(store.ledger.report('*').rows.length, 1)
})

test('飞书慢回复只创建一张进度卡，按真实耗时更新，去重并在原卡片提交结果', async (t) => {
  const { hub, log, event, advance, complete, history } = fixture(t)
  const hello = event('你好')
  await hub.dispatch(hello)
  await hub.dispatch(hello)
  await advance(499)
  assert.equal(log.length, 0)
  await advance(1)
  assert.equal(JSON.parse(log[0].body).config.update_multi, true)
  assert.match(log[0].body, /正在处理.*!status.*!stop/)
  await advance(10000)
  assert.match(log[1].body, /10 秒/)
  assert.match(String(await hub.dispatch(event('!status'))), /已用 10 秒/)
  complete({ answer: '你好 👋' })
  await advance(1)
  await advance(20000)
  assert.deepEqual(
    log.map((m) => [m.action, m.target]),
    [
      ['interactive', 'chat'],
      ['patch', 'card-1'],
      ['patch', 'card-1'],
    ],
  )
  assert.match(log[2].body, /已完成.*你好 👋/)
  assert.deepEqual(
    history().map((m) => m.body),
    ['你好', '你好 👋'],
  )
  assert.equal(history()[1].delivery?.state, 'sent')
  assert.match(String(await hub.dispatch(event('!status'))), /没有运行/)
})

test('快速回答只发文字，未授权消息没有进度卡', async (t) => {
  const { hub, log, event, advance, complete } = fixture(t)
  assert.match(String(await hub.dispatch(event('你好', { sender: 'guest' }))), /未获授权/)
  await hub.dispatch(event('你好'))
  complete({ answer: '快答' })
  await tick()
  await advance(20000)
  assert.deepEqual(log, [{ action: 'text', target: 'chat', body: JSON.stringify({ text: '快答' }) }])
})

test('飞书 !stop 结束原卡片，迟到的结果不会再发送', async (t) => {
  const { hub, log, event, advance, complete, history } = fixture(t)
  await hub.dispatch(event('你好'))
  await advance(500)
  await hub.dispatch(event('!stop'))
  complete({ answer: '迟到' })
  await tick()
  await advance(15000)
  assert.equal(log.length, 2)
  assert.match(log[1].body, /已停止/)
  assert.equal(history().at(-1)?.delivery?.state, 'notified')
})

test('连接失败只提示原因，内部信息留在工作台，历史指令不会转发', async (t) => {
  const { hub, log, event, advance, complete, history } = fixture(t)
  await hub.dispatch(event('你好'))
  await advance(500)
  complete({ error: '内部地址', failure: 'connection' })
  await tick()
  assert.equal(log[1].action, 'patch')
  assert.match(log[1].body, /连接失败.*模型服务/)
  assert.doesNotMatch(log[1].body, /内部地址/)
  assert.doesNotMatch(String(await hub.dispatch(event('!history'))), /内部地址/)
  assert.equal(history()[1].body, '内部地址')
  assert.equal(history()[1].delivery?.state, 'notified')
})

test('模型限流时在原卡提示等待，状态可查，结束时不泄露服务详情或重复发信', async (t) => {
  const { hub, log, event, advance, complete, history } = fixture(t)
  const assistant = hub.personal!
  let calls = 0
  hub.personal = (job, signal, progress) => {
    calls++
    progress?.(limitedModel)
    return assistant(job, signal, progress)
  }
  await hub.dispatch(event('周五改期'))
  await advance(500)
  assert.match(log[0].body, /模型服务限流.*无需重复发送/)
  assert.match(String(await hub.dispatch(event('!status'))), /模型服务限流/)
  complete({ error: '内部限流信息', failure: 'limited' })
  await advance(1)
  await advance(120000)
  assert.equal(calls, 1)
  assert.deepEqual(
    log.map((m) => m.action),
    ['interactive', 'patch'],
  )
  assert.equal(log[1].target, 'card-1')
  assert.match(log[1].body, /模型服务限流.*本次请求未完成/)
  assert.doesNotMatch(log[1].body, /内部限流信息|无需重复发送/)
  assert.equal(history()[1].delivery?.state, 'notified')
})

for (const fail of ['create', 'patch'] as const)
  test('卡片 ' + fail + ' 失败时自动退回普通消息', async (t) => {
    const { hub, log, event, advance, complete, history } = fixture(t, { fail })
    await hub.dispatch(event('问题'))
    await advance(500)
    complete(fail === 'create' ? { error: '内部详情' } : { answer: '实际答案' })
    await tick()
    assert.equal(log.at(-1)?.action, 'text')
    assert.match(log.at(-1)!.body, fail === 'create' ? /稍后重试/ : /实际答案/)
    assert.doesNotMatch(JSON.stringify(log), /内部详情/)
    assert.equal(history()[1].delivery?.state, fail === 'create' ? 'notified' : 'sent')
  })

test('长回复按 Unicode 字符保留卡片前段，余下正文只发送一次', async (t) => {
  const { hub, log, event, advance, complete } = fixture(t)
  await hub.dispatch(event('问题'))
  await advance(500)
  const first = '一'.repeat(2999) + '🌙'
  complete({ answer: first + '尾声' })
  await tick()
  assert.equal(log.length, 3)
  assert.equal(JSON.parse(log[1].body).body.elements[0].text.content, first)
  assert.equal(JSON.parse(log[2].body).text, '尾声')
})

test('快速超时也给出状态，草稿咨询不自动发布进度或终稿', async (t) => {
  const { hub, log, event, advance, complete, store, id, owner } = fixture(t)
  await hub.dispatch(event('你好'))
  complete({ error: '内部错误', failure: 'timeout' })
  await tick()
  assert.equal(log.length, 1)
  assert.match(log[0].body, /处理超时/)
  assert.doesNotMatch(log[0].body, /内部错误/)
  hub.saveBot(owner, { ...store.bots.get(id)!, policy: 'draft' })
  await hub.dispatch(event('草稿'))
  await advance(11000)
  assert.equal(log.length, 1)
})

test('进度卡请求不返回时，普通答复最多额外等四秒', async (t) => {
  const { hub, log, event, advance, complete } = fixture(t, { pending: new Promise(() => {}) })
  await hub.dispatch(event('问题'))
  await advance(500)
  complete({ answer: '实际答案' })
  await tick()
  await advance(4000)
  assert.deepEqual(
    log.map((m) => m.action),
    ['interactive', 'text'],
  )
})

for (const action of ['unbind', 'disconnect', 'draft'] as const)
  test('创建卡片期间 ' + action + ' 不再投递后续内容', async (t) => {
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    const { hub, log, event, advance, complete, controller, store, id, owner } = fixture(t, { pending })
    await hub.dispatch(event('问题'))
    await advance(500)
    if (action === 'unbind') await hub.dispatch(event('!leave'))
    if (action === 'disconnect') controller.abort()
    if (action === 'draft') hub.saveBot(owner, { ...store.bots.get(id)!, policy: 'draft' })
    complete({ answer: '禁止投递' })
    await tick()
    release()
    await advance(20000)
    assert.equal(log.length, 1)
    assert.doesNotMatch(log[0].body, /禁止投递/)
  })

test('群聊卡片留在原话题，不出现私聊指令', async (t) => {
  const { send, log } = fixture(t)
  const port = send.progress!({ platform: 'feishu', chat: 'team', group: true, thread: 'original' })
  await port.render({ phase: 'waiting', seconds: 1 })
  await port.render({ phase: 'done', seconds: 2, answer: '答复' })
  assert.deepEqual(
    log.map((m) => [m.action, m.target]),
    [
      ['thread', 'original'],
      ['patch', 'card-1'],
    ],
  )
  assert.doesNotMatch(log[0].body, /!stop|!status/)
})

test('本机咨询识别连续无 HTTP 状态的 Claude 重试，限流与短暂断连仍允许恢复', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'egri-retry-'))
  const before = process.env.PATH
  t.after(() => {
    process.env.PATH = before
    rmSync(directory, { recursive: true, force: true })
  })
  process.env.PATH = directory + ':' + before
  const steps: string[] = []
  const run = async (statuses: (number | null)[], final: object = { type: 'result', result: '已恢复' }) => {
    const events = statuses.map((error_status) => ({
      type: 'system',
      subtype: 'api_retry',
      error: 'unknown',
      error_status,
    }))
    const lines = [...events, final].map((e) => JSON.stringify(e))
    writeFileSync(
      join(directory, 'claude'),
      "#!/bin/sh\ncat >/dev/null\ncat <<'EOF_CLI'\n" + lines.join('\n') + '\nEOF_CLI\n',
      { mode: 0o700 },
    )
    return personalAssistant(
      { id: 'job', session: 'session', agent: 'claude', prompt: '你好' },
      AbortSignal.timeout(5000),
      (step) => steps.push(step),
    )
  }
  assert.equal((await run([null, null, null, null])).failure, 'connection')
  assert.equal((await run([null, null, 429, 429, 429, 429, 503, null, null])).answer, '已恢复')
  assert.equal(steps.filter((step) => step === limitedModel).length, 1)
  assert.notEqual(steps.at(-1), limitedModel)
  const failure = { type: 'result', is_error: true }
  assert.equal((await run([429], failure)).failure, 'limited')
  assert.equal((await run([], { ...failure, api_error_status: 429 })).failure, 'limited')
  assert.equal((await run([429], { ...failure, api_error_status: 503 })).failure, undefined)
  assert.equal((await run([429])).answer, '已恢复')
})

test('MR 评审和助手无进展时不输出中间内容', async (t) => {
  const { send, log } = fixture(t)
  const port = send.progress!({ platform: 'feishu', chat: 'owner', group: false })
  await port.render({ phase: 'reviewIdle', seconds: 1802, answer: 'PRIVATE' })
  await port.render({ phase: 'assistantIdle', seconds: 1811, answer: 'PRIVATE' })
  assert.match(log[1].body, /连续 30 分钟没有新的模型输出或工具进展/)
  assert.match(log[0].body, /MR 评审在设定的时间内/)
  assert.doesNotMatch(JSON.stringify(log), /PRIVATE/)
})
