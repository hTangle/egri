import { test } from 'node:test'
import assert from 'node:assert/strict'
import { unified } from 'unified'
import parse from 'remark-parse'
import gfm from 'remark-gfm'
import { boundedAnswer, canFormatReply, feishuMarkdown, replyParts } from '../server/feishu-markdown.ts'
import { updateStream } from '../server/feishu-stream.ts'
import { fixture } from './feishu-fixture.ts'
import { topicFixture } from './topic-fixture.ts'
import { analysisSummary } from '../server/runtime/parallel-analysis.ts'

const md = unified().use(parse).use(gfm)
const fence = '```'
const lines = '  const message = "🦊";\n\n'.repeat(1100) + '  // end'
const tableHeader = '| 序号 | 结果 |\n| --- | --- |'
const rows = Array.from({ length: 1500 }, (_, i) => '| ' + i + ' | **成功** |')
const answer = [fence + 'ts\n' + lines + '\n' + fence, tableHeader + '\n' + rows.join('\n')].join('\n\n')

test('短答复中的下划线标题、缩进代码及相对链接转换成可投递的 Markdown', async (t) => {
  const f = fixture(t)
  await f.hub.dispatch(f.event('查看结果'))
  await f.advance(500)
  const raw = '实测结果\n------\n\n    check()\n\n请阅读 [使用说明](./README.md)。'
  f.complete({ answer: raw })
  await f.advance(0)
  const card = JSON.parse(f.log.at(-1)!.body)
  assert.equal(card.body.elements[0].tag, 'markdown')
  const text = card.body.elements[0].content
  assert.match(text, /^## 实测结果\n\n```\ncheck\(\)\n```/)
  assert.match(text, /使用说明/)
  assert.doesNotMatch(text, /README/)
  assert.equal(f.history()[1].body, raw)
})

test('单段不超过四张表，短答复和长答复都保留全部表格，不误算代码中的表格', () => {
  const table = (i: number) => tableHeader + '\n| ' + i + ' | 完成 |'
  const code = fence + 'md\n' + table(99) + '\n' + fence
  for (const count of [4, 5, 120]) {
    const input = [code, ...Array.from({ length: count }, (_, i) => table(i))].join('\n\n')
    const parts = replyParts(input)
    if (count === 4) assert.deepEqual(parts, [input])
    const ids = parts.flatMap((p) => {
      const tables = md.parse(p).children.filter((node) => node.type === 'table')
      assert.ok(tables.length <= 4)
      return tables.map((table) => {
        const cell = table.children[1].children[0].children[0]
        assert.equal(cell.type, 'text')
        return Number(cell.value)
      })
    })
    assert.deepEqual(
      ids,
      Array.from({ length: count }, (_, i) => i),
    )
  }
})

test('代码中的调用表达式不会令整段降级，真实不安全链接和平台标签继续受限', () => {
  assert.ok(canFormatReply('## 示例\n\n`handlers[i](result)`'))
  assert.ok(canFormatReply(fence + 'js\nhandlers[i](result)\n' + fence))
  assert.ok(!canFormatReply('## 示例\n\n`demo` [link](file:///example)'))
  assert.ok(!canFormatReply('`<at id=all>test</at>`'))
  const label = '文档'.repeat(200)
  const parts = replyParts('[' + label + '](https://example.org/' + 'q'.repeat(3000) + ')')
  assert.ok(parts.length <= 2)
  assert.equal(parts.join(''), label)
})

test('超长行内代码、标题、嵌套加粗和表格单元格分段后保持格式和全部内容', () => {
  const value = '示例🦊'.repeat(3900)
  for (const split of [replyParts, feishuMarkdown]) {
    for (const [before, after] of [
      ['`', '`'],
      ['### **', '**'],
      ['- **`', '`**'],
      [tableHeader + '\n| 1 | **', '** |'],
    ]) {
      const parts = split(before + value + after)
      assert.ok(parts.length > 1)
      const values = parts.map((part) => {
        assert.ok(Buffer.byteLength(JSON.stringify(part)) <= 24 * 1024)
        if (split === replyParts) assert.ok(part.length <= 3000)
        const node = md.parse(part).children[0]
        if (before.startsWith('###')) assert.equal(node.type, 'heading')
        if (before.startsWith('-')) assert.equal(node.type, 'list')
        if (before.startsWith('|')) assert.equal(node.type, 'table')
        if (before.includes('**')) assert.match(part, /\*\*.+\*\*/)
        if (before.includes('`')) assert.match(part, /`.+`/)
        return part.match(/[示例🦊]+/u)?.[0]
      })
      assert.equal(values.join(''), value)
    }
  }
})

function verify(parts: string[], expected = lines, count = rows.length) {
  let source = ''
  const numbers: string[] = []
  for (const part of parts) {
    assert.ok(Buffer.byteLength(JSON.stringify(part)) <= 24 * 1024)
    assert.doesNotMatch(part, /[\uD800-\uDFFF]/u)
    const nodes = md.parse(part).children
    assert.ok(nodes.length)
    for (const node of nodes) {
      if (node.type === 'code') {
        assert.equal(node.lang, 'ts')
        assert.ok(part.includes('\n' + fence))
        source += node.value
      } else {
        assert.equal(node.type, 'table')
        assert.equal(node.children[0].children.length, 2)
        for (const row of node.children.slice(1)) {
          const number = row.children[0].children[0]
          assert.equal(number.type, 'text')
          numbers.push(number.value)
          assert.equal(row.children[1].children[0].type, 'strong')
        }
      }
    }
  }
  assert.equal(source, expected)
  assert.deepEqual(
    numbers,
    rows.slice(0, count).map((_, i) => String(i)),
  )
}

test('普通答复和话题分别按卡片、富文本容量分段，代码和表格可逐块重建', () => {
  const parts = replyParts(answer)
  assert.ok(parts.every((p) => p.length <= 3000))
  verify(parts)
  verify(feishuMarkdown(answer))
})

for (const mode of ['direct', 'card', 'fallback'] as const)
  test('私聊长答复保留完整格式和发送次序 · ' + mode, async (t) => {
    const f = fixture(t, mode === 'fallback' ? { fail: 'patch' } : {})
    await f.hub.dispatch(f.event('示例'))
    if (mode !== 'direct') await f.advance(500)
    f.complete({ answer })
    await f.advance(0)
    const parts: string[] = []
    for (const row of f.log) {
      if (row.action === 'interactive') continue
      const data = JSON.parse(row.body)
      if (row.action === 'patch') {
        if (mode === 'fallback') continue
        assert.equal(data.schema, '2.0')
        assert.equal(data.body.elements[0].tag, 'markdown')
        parts.push(data.body.elements[0].content)
      } else {
        assert.equal(row.action, 'post')
        const item = data.zh_cn.content[0][0]
        assert.equal(item.tag, 'md')
        parts.push(item.text)
      }
    }
    verify(parts)
    assert.equal(f.history()[1].body, answer)
  })

test('编程话题消息从首段到末段使用同一根消息，代码与表格逐段独立', async (t) => {
  const f = await topicFixture(async (_, __, out) => {
    out.finish('test', answer)
  })
  t.after(f.close)
  const id = f.create()
  await f.request(f.enable(id))
  await f.send(id, '请检查')
  assert.ok(
    f.replies.every(
      (r, i) =>
        r.tag === 'md' &&
        r.thread &&
        r.root === f.roots[0].id &&
        r.title?.endsWith(i + 1 + '/' + f.replies.length),
    ),
  )
  verify(f.replies.map((r) => r.text))
  assert.deepEqual(f.main, [])
})

test('评审开头为代码或表格时，摘要不抽掉第一行，不破坏缩进或吞掉下位作者', () => {
  const summary = analysisSummary([
    {
      agent: 'claude',
      focus: '实现',
      answer: fence + 'go\n' + '    first()\n\n    second()\n'.repeat(90) + fence,
    },
    { agent: 'codex', focus: '结果', answer: tableHeader + '\n' + rows.join('\n') },
  ])
  const tree = md.parse(summary)
  const code = tree.children.find((n) => n.type === 'code')!
  assert.equal(code.lang, 'go')
  assert.ok(code.value.startsWith('    first()\n\n    second()'))
  assert.doesNotMatch(code.value, /完整结果|Codex/)
  const table = tree.children.find((n) => n.type === 'table')!
  assert.ok(table.children.length > 2)
  for (const r of table.children.slice(1)) assert.equal(r.children[1].children[0].type, 'strong')
  assert.equal(summary.match(/分项摘要已节选/g)?.length, 2)
})

test('超长单行表格按单元格续行，每段保留表头、分隔线和完整列数', () => {
  const value = '🌙内容'.repeat(5300)
  for (const split of [replyParts, feishuMarkdown]) {
    const parts = split(tableHeader + '\n| 1 | ' + value + ' |')
    const segments = parts.map((part) => {
      const table = md.parse(part).children[0]
      assert.equal(table.type, 'table')
      assert.equal(table.children.length, 2)
      assert.equal(table.children[1].children.length, 2)
      const node = table.children[1].children[1].children[0]
      assert.equal(node.type, 'text')
      return node.value
    })
    assert.equal(segments.join(''), value)
  }
})

test('群助手只在原话题回复，分段后保留代码缩进、空行和表格表头', async (t) => {
  const f = fixture(t)
  const bot = f.store.bots.get(f.id)!
  f.hub.saveBot(f.owner, {
    ...bot,
    defaultGroupRule: {
      activity: 'mention',
      reply: 'thread',
      groupContext: true,
      memory: true,
      participation: 'low',
    },
  })
  const code = lines.slice(0, lines.indexOf('\n', 6600)) + '\n  // end'
  const body = [
    fence + 'ts\n' + code + '\n' + fence,
    tableHeader + '\n' + rows.slice(0, 600).join('\n'),
  ].join('\n\n')
  await f.hub.dispatch(
    f.event('请分析', { group: true, chat: 'team', sender: 'member', mention: true, root: 'original' }),
  )
  f.complete({ answer: JSON.stringify({ action: 'reply', answer: body, topics: [] }) })
  await f.advance(0)
  assert.ok(f.log.length > 2)
  const parts = f.log.map((row) => {
    assert.equal(row.action, 'thread')
    assert.equal(row.target, 'original')
    const item = JSON.parse(row.body).zh_cn.content[0][0]
    assert.equal(item.tag, 'md')
    return item.text
  })
  verify(parts, code, 600)
})

test('单行代码超限或嵌套于列表和引用时保留语言、反斜线和完整内容', () => {
  const code = '🦊\\test() | "例子" '.repeat(1500) + 'end'
  const nested = ['> 1. ' + fence + 'js', '>    ' + code, '>    ' + fence].join('\n')
  for (const split of [replyParts, feishuMarkdown]) {
    const pieces = split(nested)
    assert.ok(pieces.length > 1)
    assert.equal(
      pieces
        .map((p) => {
          const quote = md.parse(p).children[0]
          assert.equal(quote.type, 'blockquote')
          const list = quote.children[0]
          assert.equal(list.type, 'list')
          const block = list.children[0].children[0]
          assert.equal(block.type, 'code')
          assert.equal(block.lang, 'js')
          return block.value
        })
        .join(''),
      code,
    )
  }
})

test('表头本身超过容量时按制表符保留列，不反复复制巨型表头', () => {
  const header = '字段'.repeat(6000)
  const input = '| 编号 | ' + header + ' |\n| --- | --- |\n| 1 | 示例 |\n| 2 | 第二行 |'
  for (const split of [replyParts, feishuMarkdown]) {
    const parts = split(input)
    assert.equal(
      parts
        .map((p) => {
          const block = md.parse(p).children[0]
          assert.equal(block.type, 'code')
          return block.value
        })
        .join(''),
      '编号\t' + header + '\n1\t示例\n2\t第二行',
    )
  }
})

test('流式卡片用独立的首段完成更新，余下各段与普通发送一致', async () => {
  const [first, ...rest] = replyParts(answer)
  let rendered = ''
  await updateStream(
    {
      card: {
        async create() {
          return assert.fail('不新建卡片')
        },
        async update(req) {
          const payload = JSON.parse(req!.data.card.data)
          assert.equal(payload.config.streaming_mode, false)
          assert.equal(payload.body.elements[0].tag, 'markdown')
          rendered = payload.body.elements[0].content
          return { code: 0 }
        },
      },
      cardElement: {
        async content() {
          return assert.fail('终稿不更新草稿')
        },
      },
    },
    { id: 'card-1', sequence: 9 },
    { phase: 'done', seconds: 30, answer: first },
  )
  verify([rendered, ...rest])
})

test('正文达到历史上限时，节选说明和来源不能落在未闭合的代码中', () => {
  const citation = '\n\n本轮参考 · 发布清单'
  const result = boundedAnswer(fence + 'sh\n' + '  echo "🦊"\n'.repeat(8000) + fence, citation)
  assert.ok(result.length <= 64000)
  assert.ok(result.endsWith(citation))
  const nodes = replyParts(result).flatMap((p) => md.parse(p).children)
  assert.equal(nodes[0].type, 'code')
  assert.equal(nodes.at(-2)?.type, 'paragraph')
  assert.equal(nodes.at(-1)?.type, 'paragraph')
  for (const n of nodes) if (n.type === 'code') assert.doesNotMatch(n.value, /答复过长|本轮参考/)
})
