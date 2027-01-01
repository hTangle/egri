import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Markdown from 'react-markdown'
import gfm from 'remark-gfm'
import { feishuMarkdown } from '../server/feishu-markdown.ts'
import { fixture } from './feishu-fixture.ts'
import { matchesFinalCard, privateQuote } from '../server/feishu-quotes.ts'
import { topicFixture } from './topic-fixture.ts'

const html = (text: string) =>
  renderToStaticMarkup(createElement(Markdown, { remarkPlugins: [gfm], children: text }))

test('飞书首问只作一次标题，助手正文独占 md 段落，保留 MR 链接、版本、列表和 diff', async (t) => {
  const question = '这个是哪个 commit 合入的'
  const answer = [
    '通过 **[MR !42 — 示例表格标题](https://example.com/mr/42)** 合入 `v1.0.1`。',
    '- **修改 commit**：`abc1234`\n- **合入 commit**：`def5678`',
    '已核实实际 diff',
    '```diff\n- extra={hasTitle && showTitle}\n+ extra={showTitle}\n```',
  ].join('\n\n')
  const f = await topicFixture(async (_, _input, out) => {
    out.native('native')
    out.delta('a', '不转发草稿')
    out.finish('a', answer)
    return undefined
  })
  t.after(f.close)
  const id = f.create()
  await f.request(f.enable(id))
  await f.send(id, question)
  assert.equal(f.roots[0].heading, question + '\nClaude Code · 开发会话 #' + id.slice(0, 8))
  assert.deepEqual(f.replies, [
    { root: f.roots[0].id, tag: 'md', title: 'Claude Code', text: answer, thread: true },
  ])
  const rendered = html(f.replies[0].text)
  assert.match(rendered, /<strong><a href="https:\/\/example.com\/mr\/42">MR !42/)
  assert.match(rendered, /<code>v1\.0\.1<\/code>/)
  assert.match(rendered, /<li><strong>修改 commit<\/strong>/)
  assert.match(rendered, /<pre><code class="language-diff">- extra=/)
  assert.doesNotMatch(rendered, /\*\*|```|草稿/)
  await f.send(id, '再看一下 **变更**')
  assert.equal(f.roots.length, 1)
  assert.equal(f.replies[1].title, '我')
  assert.equal(f.replies[1].text, '再看一下 **变更**')
})

test('首问含 Markdown 时保留在话题内，正文安全处理 @、图片和非网页链接', async (t) => {
  const f = await topicFixture()
  t.after(f.close)
  const id = f.create()
  await f.request(f.enable(id))
  const prompt = [
    '## 看看 [文档][doc]',
    '<at user_id="all">大家</at> ![图](img_v3_test) [脚本](javascript:alert(1)) [本地](file:///tmp/x)',
    '[doc]: https://example.org/docs',
  ].join('\n\n')
  await f.send(id, prompt)
  assert.doesNotMatch(f.roots[0].heading, /看看|img_v3|user_id/)
  assert.equal(f.replies[0].title, '我')
  const body = f.replies[0].text
  assert.doesNotMatch(body, /img_v3|javascript:|file:|(?<!\\)<at\b/)
  const rendered = html(body)
  assert.match(rendered, /<h2>看看 <a href="https:\/\/example.org\/docs">文档<\/a><\/h2>/)
  assert.doesNotMatch(rendered, /<img|<at\b/)
  assert.match(rendered, /图 脚本 本地/)
})

test('长 diff 每段独立渲染，反斜线、缩进、引号和 Unicode 字符不丢失', () => {
  const source = '-   old("🌙")\n+   new("例\\n")\n'.repeat(2400) + '+ end'
  const parts = feishuMarkdown('```diff\n' + source + '\n```')
  assert.ok(parts.length > 1)
  for (const part of parts) {
    assert.ok(Buffer.byteLength(JSON.stringify(part)) <= 24 * 1024)
    assert.ok(part.startsWith('```diff\n') && part.endsWith('\n```'))
    assert.doesNotMatch(part, /[\uD800-\uDFFF]/u)
  }
  assert.ok(parts.map((part) => part.slice(8, -4)).join('') === source)
})

test('长表格重复列名、有序列表接续编号，完整内容分段后仍可解析', () => {
  const row = '| 编号 | 版本 |\n| --- | --- |\n'
  const rows = Array.from({ length: 1100 }, (_, i) => '| ' + (i + 1) + ' | `version-' + i + '` |')
  const tables = feishuMarkdown(row + rows.join('\n'))
  assert.ok(tables.length > 1)
  assert.ok(tables.every((part) => (html(part).match(/<th>/g) ?? []).length === 2))
  assert.equal(
    tables.reduce((n, part) => n + part.split('\n').length - 2, 0),
    rows.length,
  )
  const list = feishuMarkdown(rows.map((_, i) => i + 1 + '. **验证第 ' + i + ' 项**').join('\n'))
  assert.ok(list.length > 1)
  let next = 1
  for (const part of list) {
    assert.ok(part.startsWith(next + '. '))
    next += part.split('\n').length
  }
  assert.equal(next, rows.length + 1)
})

test('飞书建话题前先隐藏疑似凭据，只有引用定义时也给出提示', async (t) => {
  const f = await topicFixture()
  t.after(f.close)
  const id = f.create()
  await f.request(f.enable(id))
  await f.send(id, 'password=example-only')
  assert.doesNotMatch(JSON.stringify([f.roots, f.replies]), /example-only/)
  assert.match(f.roots[0].heading, /password〔敏感内容已隐藏〕/)
  assert.equal(f.replies.length, 1)
  assert.equal(f.replies[0].tag, 'md')
  assert.match(f.replies[0].text, /答复 password〔敏感内容已隐藏〕/)
  await f.send(id, '[a]: https://example.org')
  assert.match(f.replies[1].text, /没有可显示的正文/)
  assert.doesNotMatch(JSON.stringify(f.replies), /工作台|可能包含凭据/)
})

test('关闭同步后停止发送长消息剩余各段，不补发到主私聊', async (t) => {
  const f = await topicFixture()
  t.after(f.close)
  const id = f.create()
  await f.request(f.enable(id))
  const port = f.hub.topicPort!('feishu')!
  const reply = port.reply
  port.reply = async (...args) => {
    const result = await reply(...args)
    await f.runtime.request({ op: 'unlink', id, platform: 'feishu' })
    return result
  }
  await f.send(id, '例🌙'.repeat(9500))
  assert.equal(f.replies.length, 1)
  assert.match(f.replies[0].title!, /^我 · 1\/[2-9]/)
  assert.deepEqual(f.main, [])
  assert.deepEqual(f.runtime.detail(id).session.links, [])
})

const capabilities = [
  '我是你的只读助手，主要能力如下：',
  '',
  '- **只读执行命令与项目分析**：分析项目目录。',
  '- **调用原生 Skill**：使用授权技能。',
  '- **代码评审与开发派发**：查阅差异。',
  '- **定时提醒**：查看安排。',
  '- **状态查询**：查阅日志。',
  '',
  '你可以直接告诉我想查什么。',
].join('\n')

test('先发进度再回填的普通卡使用 2.0，标题、行内代码和嵌套列表保留在同一条消息', async (t) => {
  const { send, log } = fixture(t)
  const port = send.progress!({ platform: 'feishu', chat: 'chat' })
  await port.render({ phase: 'running', seconds: 10 })
  const answer = [
    '查询完成。',
    '',
    '## 实测结果',
    '',
    '1. **进程状态**',
    '   - `example-service` 运行中',
    '     - 延迟 `4ms`',
    '',
    '### 后续建议',
    '',
    '> 保持观察。',
  ].join('\n')
  await port.render({ phase: 'done', seconds: 40, answer })
  assert.deepEqual(
    log.map((r) => [r.action, r.target]),
    [
      ['interactive', 'chat'],
      ['patch', 'card-1'],
    ],
  )
  for (const { body } of log) {
    const card = JSON.parse(body)
    assert.equal(card.schema, '2.0')
    assert.equal(card.config.update_multi, true)
    assert.equal(card.elements, undefined)
    assert(!card.body.elements.some((el: { tag: string }) => el.tag === 'note'))
  }
  const final = JSON.parse(log[1].body)
  assert.equal(final.header.title.content, '已完成 · 40 秒')
  assert.deepEqual(final.body.elements, [{ tag: 'markdown', element_id: 'reply_body', content: answer }])
  assert(matchesFinalCard(log[1].body, answer, 40, false))
  assert(!matchesFinalCard(log[1].body, answer, 40, true))
  assert(!matchesFinalCard(log[1].body, answer, 39, false))
  final.body.elements.push({ tag: 'button' })
  assert(!matchesFinalCard(JSON.stringify(final), answer, 40, false))
})

test('旧版普通卡仍能按原文确认送达，不与流式卡混淆', () => {
  const legacy = JSON.stringify({
    header: { title: { content: '已完成 · 5 秒' } },
    elements: [{ tag: 'markdown', content: '## 结果' }],
  })
  assert(matchesFinalCard(legacy, '## 结果', 5, false))
  assert(!matchesFinalCard(legacy, '## 结果', 5, true))
})

for (const mode of ['direct', 'card', 'rejected'] as const)
  test('机器人能力列表保留五项加粗，原私聊可引用 · ' + mode, async (t) => {
    const f = fixture(t, mode === 'rejected' ? { fail: 'patch' } : {})
    await f.hub.dispatch(f.event('你能做什么'))
    if (mode !== 'direct') await f.advance(500)
    f.complete({ answer: capabilities })
    await f.advance(mode === 'direct' ? 0 : 1500)
    const actions = f.log.map((r) => r.action)
    assert.deepEqual(
      actions,
      mode === 'direct'
        ? ['post']
        : mode === 'card'
          ? ['interactive', 'patch']
          : ['interactive', 'patch', 'post'],
    )
    const { body, target } = f.log.at(-1)!
    const card = mode === 'card'
    const element = card ? JSON.parse(body).body.elements[0] : JSON.parse(body).zh_cn.content[0][0]
    assert.equal(target, card ? 'card-1' : 'chat')
    assert.equal(element.tag, card ? 'markdown' : 'md')
    const text = card ? element.content : element.text
    assert.equal(text, capabilities)
    assert.equal(html(text).match(/<li><strong>/g)?.length, 5)
    assert.equal(f.history()[1].delivery?.state, 'sent')
    if (card) {
      assert.ok(matchesFinalCard(body, capabilities, 2, false))
      assert.ok(!matchesFinalCard(body, capabilities + 'x', 2, false))
      assert.ok(!matchesFinalCard(body, capabilities, 2, true))
    }
    const read = privateQuote(
      {
        get: async () => ({
          data: {
            items: [
              {
                message_id: 'result',
                chat_id: 'chat',
                sender: { sender_type: 'app', id_type: 'app_id', id: 'app' },
                msg_type: card ? 'interactive' : 'post',
                create_time: '100000',
                body: { content: body },
              },
            ],
          },
        }),
      },
      'app',
      f.controller.signal,
    )
    const quote = await read(f.event('继续', { root: 'result' }), 'result')
    assert.equal(quote?.text, capabilities)
    assert.equal(quote?.role, 'assistant')
  })

test('普通答复不激活飞书提及、图片或不安全链接，系统通知保持原文', async (t) => {
  const { send, log } = fixture(t)
  const link = { platform: 'feishu' as const, chat: 'chat' }
  for (const unsafe of [
    '<at user_id="all">所有人</at>',
    '![图片](https://example.org)',
    '[链接](file:///tmp/a)',
    '[链接](https://user:pass@example.org)',
  ]) {
    const answer = '**注意** ' + unsafe
    await send(link, answer, undefined, { markdown: true })
    assert.equal(log.at(-1)?.action, 'text')
    await send.progress!(link).render({ phase: 'done', seconds: 1, answer })
    assert.equal(JSON.parse(log.at(-1)!.body).body.elements[0].text.tag, 'plain_text')
    assert(matchesFinalCard(log.at(-1)!.body, answer, 1, false))
    assert(!matchesFinalCard(log.at(-1)!.body, answer, 1, true))
  }
  await send(link, '**通知**')
  assert.equal(log.at(-1)?.action, 'text')
})

test('本人任务通知仅对已检查的结果摘录渲染，标题和私密活动保持纯文本，始终禁止转发', async (t) => {
  const { send, log } = fixture(t)
  const label = '任务 · **标题**'
  const excerpt = '## 完成\n\n- **测试** `passed`'
  await send.topic!.ownerReport!('owner', label, 'one', excerpt)
  await send.topic!.ownerReport!('owner', label, 'two')
  assert.equal(log.length, 2)
  const [report, activity] = log.map(({ action, body, target }) => {
    assert.equal(action, 'interactive')
    assert.equal(target, 'owner')
    const card = JSON.parse(body)
    assert.equal(card.schema, '2.0')
    assert.equal(card.config.enable_forward, false)
    assert.deepEqual(card.body.elements[0].text, { tag: 'plain_text', content: label })
    return card.body.elements
  })
  assert.equal(activity.length, 1)
  assert.deepEqual(report[1], { tag: 'markdown', content: excerpt })
})

test('普通进度卡的安全草稿支持 Markdown，终稿原位更新，未授权链接不激活', async (t) => {
  const { send, log } = fixture(t)
  const port = send.progress!({ platform: 'feishu', chat: 'chat' })
  const draft = '## 进展\n\n`demo`'
  await port.render({ phase: 'running', seconds: 1, generated: 20, draft })
  assert.equal(JSON.parse(log[0].body).body.elements[0].tag, 'markdown')
  await port.render({
    phase: 'running',
    seconds: 2,
    generated: 40,
    draft: '[链接](https://user:pass@example.org)',
  })
  assert.equal(JSON.parse(log[1].body).body.elements[0].text.tag, 'plain_text')
  await port.render({ phase: 'done', seconds: 3, answer: draft })
  assert.equal(log[2].action, 'patch')
  assert(matchesFinalCard(log[2].body, draft, 3, false))
})

test('群内引用和话题使用原目标，继续在原卡更新，不展示私聊草稿', async (t) => {
  const { send, log } = fixture(t)
  for (const address of [{ thread: 'topic' }, { quote: 'quoted' }]) {
    const link = { platform: 'feishu' as const, chat: 'chat', group: true, ...address }
    await send(link, capabilities, 'unique', { markdown: true })
    const row = log.at(-1)!
    assert.equal(row.action, address.thread ? 'thread' : 'reply')
    assert.equal(row.target, address.thread || address.quote)
    assert.equal(JSON.parse(row.body).zh_cn.content[0][0].tag, 'md')
    const port = send.progress!(link)
    await port.render({ phase: 'running', seconds: 1, generated: 6, draft: 'PRIVATE' })
    assert.doesNotMatch(log.at(-1)!.body, /PRIVATE/)
    await port.render({ phase: 'done', seconds: 2, answer: capabilities })
    assert.equal(log.at(-1)?.action, 'patch')
    const card = JSON.parse(log.at(-1)!.body)
    assert.equal(card.schema, '2.0')
    assert.deepEqual(card.body.elements, [
      { tag: 'markdown', element_id: 'reply_body', content: capabilities },
    ])
  }
})
