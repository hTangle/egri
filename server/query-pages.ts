import { projectToolNames } from './project-tools.ts'
import { safeContent } from './assistant-content.ts'
import { z } from 'zod'
import { hideLocalPaths } from './assistant-paths.ts'
import { displayQuery, redactText } from './assistant-query.ts'
import type { SkillAction } from './assistant-skill-control.ts'
import { rankHistory, type Lookup } from './consultation-history.ts'

const page = z
  .int()
  .min(-4096)
  .max(4096)
  .refine((p) => p !== 0)
const word = z.string().trim().min(1).max(160)
const view = z.strictObject({
  pages: z.array(page).min(1).max(32).optional(),
  size: z.int().min(200).max(64000).optional(),
  match: z.union([word, z.array(word).min(1).max(8)]).optional(),
  previous: z.array(page).min(1).max(32).optional(),
  history: word.optional(),
  take: z.int().min(1).max(100).optional(),
})
type View = z.infer<typeof view>

function splitPages(text: string, size: number) {
  const pages: string[] = []
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + size, text.length)
    if (end < text.length && /[\ud800-\udbff]/.test(text[end - 1])) end--
    pages.push(text.slice(start, end))
    start = end
  }
  return pages
}

function pageWidth(limit: number, size?: number) {
  return size ?? Math.min(4000, Math.max(200, Math.floor((limit - 72) / 3)))
}
export function queryPages(text: string, question: string, limit: number, request: View) {
  const { pages, match, size } = request
  if (!pages && !match && text.length <= Math.min(size ?? limit, limit)) return text
  // A short, single-page diagnostic must still reach the caller on a keyword miss.
  if (text.length <= Math.min(200, limit)) return text
  const width = pageWidth(limit, size)
  const chunks = splitPages(text, width)
  const count = chunks.length
  const selected = new Set<number>()
  if (pages) for (const n of pages) selected.add(n > 0 ? n - 1 : count + n)
  if (match) {
    for (const key of [match].flat()) {
      const needle = key.toLowerCase()
      chunks.forEach((part, i) => {
        const next = chunks[i + 1] ?? ''
        if (part.toLowerCase().includes(needle)) selected.add(i)
        if (
          needle.length > 1 &&
          (part.slice(1 - needle.length) + next.slice(0, needle.length - 1)).toLowerCase().includes(needle)
        ) {
          selected.add(i)
          if (next) selected.add(i + 1)
        }
      })
    }
  } else if (!pages) {
    // A plain command remains valid. Keep the start, ending and relevant pages.
    selected.add(0)
    selected.add(count - 1)
    const hits = rankHistory(chunks, question)
    for (const { score, i } of hits
      .map((hit, i) => ({ score: hit.score, i }))
      .sort((a, b) => b.score - a.score))
      if (score) selected.add(i)
  }
  const title = '〔分段摘录 · 共 ' + count + ' 页 · 每页最多 ' + width + ' 字符〕'
  if (!selected.size) return title + ' 未检索到匹配内容。'
  let result = title
  for (const i of selected) {
    if (result.length >= limit) break
    result += '\n〔第 ' + (i + 1) + ' 页〕\n' + (chunks[i] ?? '页码超出范围。')
  }
  return displayQuery(result, limit)
}

// One instance per tool per turn. A subsequent, independently needed query can
// request additional pages of the previous result without rerunning that command.
export function pagedAction(
  action: SkillAction,
  question: string,
  limit: number,
  roots: string[],
  lookup?: Lookup,
): SkillAction {
  const schema = action.schema.inputSchema as { properties?: Record<string, unknown> }
  let last: { text: string; width: number } | undefined
  return {
    schema: {
      ...action.schema,
      inputSchema: {
        ...schema,
        properties: { ...schema.properties, view: z.toJSONSchema(view, { target: 'draft-7' }) },
      },
    },
    async call(raw: unknown) {
      const { view: requested, ...args } = z.object({ view: view.optional() }).passthrough().parse(raw)
      const selection = requested ?? {}
      const previous = last
      const output = hideLocalPaths(redactText(await action.call(args)), roots)
      if (!(await safeContent(output))) throw Error('unsafe output')
      let extra = ''
      if (selection.history && lookup) {
        const rows = lookup(selection.history, selection.take ?? 4, Math.floor(limit / 4))
        if (rows.length && (await safeContent(JSON.stringify(rows))))
          extra = displayQuery('\n〔相关旧消息，仅作参考〕\n' + JSON.stringify(rows), Math.floor(limit / 3))
      }
      if (selection.previous && previous) {
        extra +=
          '\n〔上次查询〕' +
          queryPages(previous.text, '', Math.floor(limit / 3), {
            pages: selection.previous,
            size: previous.width,
          })
      }
      const room = limit - extra.length
      // Source scopes or file membership can change within a single turn.
      if (!projectToolNames.includes(action.schema.name))
        last = { text: output, width: pageWidth(room, selection.size) }
      return queryPages(output, question, room, selection) + extra
    },
  }
}
