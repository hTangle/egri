import type { PhrasingContent } from 'mdast'
import parse from 'remark-parse'
import { unified } from 'unified'
import { markdownPlugins } from './markdown.ts'
import type { RemoteDetail } from '../shared.ts'

const markdown = unified().use(parse).use(markdownPlugins).freeze()

function text(parts: PhrasingContent[]): string {
  return parts
    .map((p) => {
      if (p.type === 'text' || p.type === 'inlineCode') return p.value
      if (p.type === 'break') return ' '
      return 'children' in p ? text(p.children) : ''
    })
    .join('')
}

// Show only explicit, top-level GFM checklists in the final visible answer.
// This view never writes native task state or reads quoted text, URLs or tools.
export function replyChecklist(source: string): RemoteDetail['todos'] {
  if (source.length > 32000 || !/^[*+-] \[[ xX]\] /m.test(source)) return []
  try {
    const items: RemoteDetail['todos'] = []
    for (const node of markdown.parse(source).children) {
      if (node.type !== 'list' || node.ordered) continue
      for (const row of node.children) {
        const first = row.children[0]
        if (typeof row.checked !== 'boolean' || first?.type !== 'paragraph') continue
        const content = text(first.children).replace(/\s+/g, ' ').trim()
        if (!content) continue
        if (items.length >= 200) return []
        items.push({ content, status: row.checked ? 'completed' : 'pending' })
      }
    }
    return items
  } catch {
    return []
  }
}
