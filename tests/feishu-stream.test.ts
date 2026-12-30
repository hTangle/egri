import { test } from 'node:test'
import assert from 'node:assert/strict'
import { feishuMessages } from '../server/feishu-messages.ts'
import { privateQuote } from '../server/feishu-quotes.ts'
import { answerDraft, ReplyProgress } from '../server/reply-progress.ts'
import type { StreamApi, StreamCard } from '../server/feishu-stream.ts'
import { setImmediate as tick } from 'node:timers/promises'

test('CardKit 同一实体连续更新，重连后序号递增，完成卡可在原私聊验证引用', async () => {
  const events: string[] = []
  let body = '',
    stream: StreamCard | undefined,
    cardId = ''
  const kit: StreamApi = {
    card: {
      async create(r) {
        assert.equal(JSON.parse(r!.data.data).config.streaming_mode, true)
        events.push('create')
        return { code: 0, data: { card_id: 'stream' } }
      },
      async update(r) {
        assert.equal(r!.path.card_id, 'stream')
        body = r!.data.card.data
        events.push('final-' + r!.data.sequence)
        return { code: 0 }
      },
    },
    cardElement: {
      async content(r) {
        assert.equal(r!.path.element_id, 'stream_body')
        events.push('edit-' + r!.data.sequence)
        return { code: 0 }
      },
    },
  }
  const signal = new AbortController().signal
  const port = () =>
    feishuMessages(
      {
        async create(r) {
          assert.equal(JSON.parse(r!.data.content).data.card_id, 'stream')
          events.push('post')
          return { code: 0, data: { message_id: 'card' } }
        },
        async patch() {
          throw Error('unexpected')
        },
        async reply() {
          throw Error('unexpected')
        },
      },
      signal,
      undefined,
      undefined,
      kit,
    ).progress!({ platform: 'feishu', chat: 'direct' }, undefined, {
      uuid: 'u',
      cardId,
      stream,
      saveStream: (s) => (stream = { ...s }),
      save: (_, id) => (cardId = id),
    })
  const first = port()
  await first.render({ phase: 'running', draft: 'abc', generated: 3, seconds: 1 })
  await first.render({ phase: 'running', draft: 'abc def', generated: 7, seconds: 2 })
  await port().render({ phase: 'running', draft: 'abc def ghi', generated: 11, seconds: 3 })
  await port().render({ phase: 'done', answer: '**已处理**', seconds: 4 })
  assert.deepEqual(events, ['create', 'post', 'edit-1', 'edit-2', 'final-3'])
  assert.equal(JSON.parse(body).config.streaming_mode, false)
  const read = privateQuote(
    {
      get: async (r) => {
        assert.equal(r!.params?.card_msg_content_type, 'user_card_content')
        return {
          code: 0,
          data: {
            items: [
              {
                message_id: 'card',
                chat_id: 'direct',
                msg_type: 'interactive',
                sender: { sender_type: 'app', id_type: 'app_id', id: 'app' },
                create_time: '123',
                body: { content: body },
              },
            ],
          },
        }
      },
    },
    'app',
    signal,
  )
  const event = {
    sender: 'owner',
    id: 'id',
    chat: 'direct',
    platform: 'feishu' as const,
    group: false,
    text: '继续',
    mention: false,
    root: 'card',
  }
  assert.equal((await read(event, 'card'))?.text, '**已处理**')
  body = body.replace('"streaming_mode":false', '"streaming_mode":true')
  assert.equal(await read(event, 'card'), undefined)
})
test('无 CardKit 时只回退到一张普通卡，不将进度正文投向群', async () => {
  const events: string[] = []
  const kit: StreamApi = {
    card: {
      async create() {
        events.push('probe')
        throw Error()
      },
      async update() {
        throw Error()
      },
    },
    cardElement: {
      async content() {
        throw Error()
      },
    },
  }
  const port = feishuMessages(
    {
      async create(r) {
        events.push(r!.data.content)
        return { code: 0, data: { message_id: 'm' } }
      },
      async patch(r) {
        events.push(r!.data.content)
        return { code: 0 }
      },
      async reply() {
        throw Error()
      },
    },
    new AbortController().signal,
    undefined,
    undefined,
    kit,
  ).progress!
  for (const group of [false, true]) {
    const p = port({ platform: 'feishu', chat: 'test', group }, undefined, {
      uuid: 'u',
      save() {},
      saveStream() {},
    })
    await p.render({ phase: 'running', generated: 3, draft: 'PRIVATE', seconds: 1 })
    await p.render({ phase: 'done', answer: '完成', seconds: 2 })
  }
  assert.equal(events.length, 5)
  assert.match(events[1], /PRIVATE/)
  assert.doesNotMatch(events[3], /PRIVATE/)
})
test('没有暴露不完整协议、工具、凭据和记忆字段，撤销即时停止更新', async (t) => {
  assert(!answerDraft('{"memory":{"text":"hidden"},"answer":"hidden"}'))
  assert(!answerDraft('{"answer":"123456789012345678901234567890 token=secret"}'))
  assert(!answerDraft('{"answer":"123456789012345678901234567890 <｜｜DSML｜｜"}'))
  assert.equal(
    answerDraft('{"answer":"123456789012345678901234567890","memory":{"text":"hidden"}}'),
    '123456789012345678901234567890',
  )
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 })
  const events: string[] = []
  const p = new ReplyProgress(
    {
      signal: new AbortController().signal,
      render: async (v) => {
        events.push(JSON.stringify(v))
      },
    },
    () => 'running',
  )
  p.stream('hidden', 'count', () => true)
  t.mock.timers.tick(1)
  await tick()
  p.stream('hidden', 'count', () => false)
  t.mock.timers.tick(2000)
  await tick()
  p.stop()
  assert.equal(events.length, 1)
  assert.doesNotMatch(events[0], /hidden/)
})

test('回复预览遇到内部路由或分段本机路径后只显示进度，不因后续片段重新显示', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 })
  for (const text of ['当前连接的内部路由是 auto/deepseek-lab-1214', '代码位于 /Us'])
    for (const mode of ['answer', 'plain'] as const) {
      const drafts: (string | undefined)[] = []
      const p = new ReplyProgress(
        {
          signal: new AbortController().signal,
          render: async (v) => {
            drafts.push(v.draft)
          },
        },
        () => 'running',
      )
      p.stream(mode === 'answer' ? '{"answer":"' + text : text, mode, () => true)
      t.mock.timers.tick(10)
      await tick()
      p.stream('ers/someone/后续文字', mode, () => true)
      t.mock.timers.tick(1500)
      await tick()
      p.stop()
      assert.deepEqual(drafts, [undefined, undefined])
    }
})
