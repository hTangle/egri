import type { Nodes, PhrasingContent, Root, RootContent, TableRow } from 'mdast'
import { unified } from 'unified'
import parse from 'remark-parse'
import gfm from 'remark-gfm'
import stringify from 'remark-stringify'
import { canRenderInCardKit } from './card-markdown.ts'

// Feishu post.md uses CommonMark + GFM, plus its own active mentions and images.
// Keep code literal, but don't give a model control of Feishu-specific elements.
const markdown = unified()
  .use(parse)
  .use(gfm, { tablePipeAlign: false })
  .use(stringify, { bullet: '-', fences: true })
  .freeze()

function safeUrl(url: string) {
  if (!/^https?:\/\//i.test(url) || /[\s<>]/.test(url)) return false
  const parsed = URL.parse(url)
  return parsed && !parsed.username && !parsed.password
}

// Keep the exact answer for durable card confirmation and quoted replies.
// Only opt in to Markdown when there is formatting and no active platform
// markup or unsafe link. Status messages and untrusted syntax stay literal.
export function canFormatReply(text: string, allowPlain = false) {
  let formatted = false
  let offset = 0
  let outsideCode = ''
  function safe(node: Nodes): boolean {
    // A call like handlers[i](arg) is not a relative link inside a code block.
    // Platform mentions and images are still checked against the entire text.
    if ((node.type === 'code' || node.type === 'inlineCode') && node.position) {
      const { start, end } = node.position
      if (start.offset !== undefined && end.offset !== undefined) {
        outsideCode += text.slice(offset, start.offset) + ' '
        offset = end.offset
      }
    }
    if (node.type === 'html' || node.type === 'image' || node.type === 'imageReference') return false
    if ((node.type === 'link' || node.type === 'definition') && !safeUrl(node.url)) return false
    if (
      node.type !== 'root' &&
      node.type !== 'paragraph' &&
      node.type !== 'text' &&
      node.type !== 'definition'
    )
      formatted = true
    return !('children' in node) || node.children.every(safe)
  }
  try {
    const tree = markdown.parse(text)
    return (
      safe(tree) &&
      (allowPlain || formatted) &&
      withinTableLimit(tree.children) &&
      canRenderInCardKit(text, outsideCode + text.slice(offset))
    )
  } catch {
    return false
  }
}

function sanitize(tree: Root) {
  const links = new Map<string, string>()
  for (const node of tree.children) {
    if (node.type === 'definition' && !links.has(node.identifier)) links.set(node.identifier, node.url)
  }

  function clean(node: Nodes): Nodes[] {
    if (node.type === 'html') return [{ type: 'text', value: node.value }]
    if (node.type === 'image' || node.type === 'imageReference')
      return [{ type: 'text', value: node.alt || '图片' }]
    if (node.type === 'definition') return []
    if ('children' in node) node.children = node.children.flatMap(clean) as typeof node.children
    if (node.type === 'link' || node.type === 'linkReference') {
      const url = node.type === 'link' ? node.url : links.get(node.identifier)
      if (!url || !safeUrl(url)) return node.children
      return [{ type: 'link', url, children: node.children }]
    }
    return [node]
  }
  clean(tree)
}

// Leave room under 30 KB for the title and JSON envelope. Check the encoded
// size, including escaped backslashes, rather than counting UTF-16 units.
const limit = 24 * 1024

// One card Markdown component accepts at most four tables. Count actual
// blocks, including those inside lists and quotes, never fenced examples.
function withinTableLimit(nodes: RootContent[]) {
  let tables = 0
  function visit(node: Nodes): boolean {
    if (node.type === 'table') return ++tables <= 4
    if (node.type === 'list' || node.type === 'listItem' || node.type === 'blockquote')
      return node.children.every(visit)
    return true
  }
  return nodes.every(visit)
}

// Post Markdown does not support Setext headings or indented code. Also
// resolve references and strip active elements before selecting a renderer.
function needsConversion(node: Nodes, text: string): boolean {
  switch (node.type) {
    case 'heading':
      if (!text.startsWith('#', node.position?.start.offset)) return true
      break
    case 'code':
      return !text.startsWith('```', node.position?.start.offset)
    case 'html':
    case 'image':
    case 'imageReference':
    case 'linkReference':
      return true
    case 'link':
    case 'definition':
      return !safeUrl(node.url)
  }
  return 'children' in node && node.children.some((child) => needsConversion(child, text))
}

function readable(node: Nodes): string {
  if ('value' in node) return node.value
  if (!('children' in node)) return ''
  const separator =
    node.type === 'tableRow'
      ? '\t'
      : ['list', 'table', 'blockquote', 'listItem'].includes(node.type)
        ? '\n'
        : ''
  return node.children.map(readable).join(separator)
}

function divide(value: string) {
  const mid = Math.ceil(value.length / 2)
  const line = value.lastIndexOf('\n', mid - 1) + 1
  let end = line > mid / 2 ? line : mid
  if (/[\uD800-\uDBFF]/.test(value[end - 1])) end++
  return [value.slice(0, end), value.slice(end)]
}

function render(children: RootContent[]) {
  return markdown.stringify({ type: 'root', children }).trimEnd()
}

// Split the leaf and clone its wrappers so each half keeps its own balanced
// Markdown delimiters. A link target stays intact, even inside a table.
function divideInline(children: PhrasingContent[], card: boolean): PhrasingContent[][] | undefined {
  if (children.length > 1) {
    const mid = Math.ceil(children.length / 2)
    return [children.slice(0, mid), children.slice(mid)]
  }
  const node = children[0]
  if (!node) return
  if (node.type === 'inlineCode' || node.type === 'text') {
    if (node.value.length < 4) return
    return divide(node.value).map((value) => [{ ...node, value }])
  }
  // Repeating a target that already fills the message could produce one
  // delivery per character. Fall back to just the label in this case.
  if (node.type === 'link' && !fits(node.url + node.url, card)) return
  if (node.type === 'strong' || node.type === 'emphasis' || node.type === 'delete' || node.type === 'link')
    return divideInline(node.children, card)?.map((part) => [{ ...node, children: part }])
}

// A single wide row still needs the original headings. Carry short cells once
// and continue the long cells under their own column, without duplicating data.
function divideRow(row: TableRow, card: boolean): TableRow[] {
  const cells = row.children.map(readable)
  const widest = Math.max(...cells.map((c) => c.length))
  if (widest < 4) return []
  const halves = row.children.map(({ children }, i) => {
    if (cells[i].length <= widest / 2) return [children, []]
    return (
      divideInline(children, card) ?? divide(cells[i]).map((value) => [{ type: 'text' as const, value }])
    )
  })
  return [0, 1].map((i) => ({
    type: 'tableRow',
    children: halves.map((pair) => ({ type: 'tableCell', children: pair[i] })),
  }))
}

function fits(text: string, card: boolean) {
  return (!card || text.length <= 3000) && Buffer.byteLength(JSON.stringify(text)) <= limit
}

type Wrap = (nodes: RootContent[]) => RootContent[]

// Each message must be independently parseable, including a code block
// nested in a list or quote. Count delimiters and repeated headings too.
function* split(nodes: RootContent[], card: boolean, wrap: Wrap = (nodes) => nodes): Generator<string> {
  const wrapped = wrap(nodes)
  const text = render(wrapped)
  if (fits(text, card) && (!card || withinTableLimit(wrapped))) {
    if (text) yield text
    return
  }
  const next = (children: RootContent[]) => split(children, card, wrap)
  if (nodes.length > 1) {
    const mid = Math.ceil(nodes.length / 2)
    yield* next(nodes.slice(0, mid))
    yield* next(nodes.slice(mid))
    return
  }
  const node = nodes[0]
  if (node.type === 'list' && node.children.length > 1) {
    const mid = Math.ceil(node.children.length / 2)
    yield* next([{ ...node, children: node.children.slice(0, mid) }])
    yield* next([
      {
        ...node,
        start: node.ordered ? (node.start ?? 1) + mid : undefined,
        children: node.children.slice(mid),
      },
    ])
    return
  }
  if (node.type === 'table') {
    const [heading, row] = node.children
    // Avoid thousands of near-identical messages if the header alone
    // uses almost all of the available space.
    if (!fits(render(wrap([{ ...node, children: [heading] }])) + ' '.repeat(128), card)) {
      yield* next([{ type: 'code', value: readable(node) }])
      return
    }
    if (node.children.length > 2) {
      const mid = Math.ceil(node.children.length / 2)
      yield* next([{ ...node, children: node.children.slice(0, mid) }])
      yield* next([{ ...node, children: [heading, ...node.children.slice(mid)] }])
      return
    }
    const halves = row && divideRow(row, card)
    if (halves?.length) {
      for (const part of halves) yield* next([{ ...node, children: [heading, part] }])
      return
    }
    // Even the minimum row cannot fit alongside the headings.
    yield* next([{ type: 'code', value: readable(node) }])
    return
  }
  if (node.type === 'blockquote' && node.children.length) {
    yield* split(node.children, card, (children) =>
      wrap([{ ...node, children: children as typeof node.children }]),
    )
    return
  }
  if (node.type === 'list' && node.children[0]?.children.length) {
    const item = node.children[0]
    yield* split(item.children, card, (children) =>
      wrap([{ ...node, children: [{ ...item, children: children as typeof item.children }] }]),
    )
    return
  }
  if (node.type === 'paragraph' || node.type === 'heading') {
    const halves = divideInline(node.children, card)
    if (halves) {
      for (const children of halves) yield* next([{ ...node, children }])
      return
    }
  }
  const value = readable(node)
  if (value.length < 4) {
    // Pathological metadata or nesting must not cause an endless split.
    if (value) yield render([{ type: 'paragraph', children: [{ type: 'text', value }] }])
    return
  }
  for (const half of divide(value)) {
    if (node.type === 'code') yield* next([{ type: 'code', lang: node.lang?.slice(0, 40), value: half }])
    else yield* next([{ type: 'paragraph', children: [{ type: 'text', value: half }] }])
  }
}

function formattedParts(tree: Root, card: boolean) {
  sanitize(tree)
  const parts = [...split(tree.children, card)]
  return parts.length ? parts : ['此消息没有可显示的正文。']
}

export function feishuMarkdown(text: string) {
  return formattedParts(markdown.parse(text), false)
}

// Preserve supported short replies as-is. Persist conversions and splits
// before any card edit or post so a retry uses the same content and cursor.
export function replyParts(text: string) {
  if (!text) return []
  try {
    const tree = markdown.parse(text)
    if (text.length <= 3000 && withinTableLimit(tree.children) && !needsConversion(tree, text))
      return [text]
    if (!tree.children.every((n) => n.type === 'paragraph' && n.children.every((c) => c.type === 'text')))
      return formattedParts(tree, true)
  } catch {
    // Malformed or deeply nested input must not suppress a checked answer.
    console.warn('飞书答复无法按 Markdown 分段，改用普通分段')
  }
  return text.match(/[\s\S]{1,3000}/gu) ?? []
}

// Quotes and tables can start without a blank line. Extract a short first
// sentence only when it is ordinary text, never half of a structured block.
export function reportLead(answer: string) {
  const first = answer.split('\n', 1)[0].trim()
  if (!first || first.length > 180) return
  const node = markdown.parse(answer.slice(0, 640)).children[0]
  if (
    node?.type === 'paragraph' &&
    node.children[0]?.type === 'text' &&
    node.children[0].value.startsWith(first)
  )
    return first
}

// A report excerpt is a deliberate disclosure boundary. Never pull later
// lines into it just to finish a table or close a fence.
export function markdownExcerpt(answer: string, max: number, notice: string) {
  const clipped = answer.length > max
  let excerpt = answer.slice(0, max).replace(/[\uD800-\uDBFF]$/, '')
  if (clipped && answer[max] !== '\n') {
    const line = excerpt.lastIndexOf('\n')
    if (line > max / 2) excerpt = excerpt.slice(0, line)
  }
  const tree = markdown.parse(excerpt)
  const last = tree.children.at(-1)
  if (
    clipped &&
    !excerpt.endsWith('\n') &&
    answer[excerpt.length] !== '\n' &&
    last?.type === 'table' &&
    last.children.length > 1
  )
    last.children.pop()
  // Serializing the tree closes an unfinished fence before the notice and
  // before any following author's section. Do not collapse code indentation.
  if (
    clipped ||
    tree.children.some((n) => n.type === 'code' || n.type === 'blockquote' || n.type === 'list')
  ) {
    sanitize(tree)
    excerpt = render(tree.children)
  }
  return clipped ? excerpt + '\n\n' + notice : excerpt
}

// Keep the existing history budget, including the final source line.
// A raw cut inside a fence would otherwise render the footnote as code.
export function boundedAnswer(answer: string, citations: string) {
  const limit = 64000 - citations.length
  if (answer.length <= limit) return answer + citations
  const notice = '…（答复过长，已节选）'
  const size = limit - notice.length - 2
  const body = answer.slice(0, size).replace(/[\uD800-\uDBFF]$/, '')
  try {
    const excerpt = markdownExcerpt(answer, size - 8, notice)
    if (excerpt.length <= limit) return excerpt + citations
  } catch {
    console.warn('答复节选格式异常，已保留可读内容')
  }
  // Serialization can expand references or escape characters past the cap.
  // Keep the original checked prefix literal in a fence longer than its runs.
  const delimiter = '~'.repeat(Math.max(3, ...Array.from(body.matchAll(/~+/g), (m) => m[0].length + 1)))
  const length = size - 2 * delimiter.length - 2
  if (length <= 0) return notice + citations
  return (
    delimiter +
    '\n' +
    body.slice(0, length).replace(/[\uD800-\uDBFF]$/, '') +
    '\n' +
    delimiter +
    '\n\n' +
    notice +
    citations
  )
}
