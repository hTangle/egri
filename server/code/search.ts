import { declaredIn, secondarySource } from './definitions.ts'
import type { Document } from './collection.ts'
import type { CodeRange } from '../../shared.ts'

type Part = CodeRange & { text: string }
const stop = new Set([
  'what',
  'this',
  'with',
  'file',
  'the',
  'please',
  '代码',
  '这个',
  '什么',
  '怎么',
  '如何',
  '说明',
  '请问',
  '一下',
  '文件',
  '项目',
  '分析',
])
export function terms(query: string) {
  const words = new Set<string>()
  for (const match of query.slice(0, 4000).matchAll(/[a-zA-Z_$][\w$]*|[\p{Script=Han}]+|\d+/gu)) {
    const s = match[0]
    if (/^\p{Script=Han}/u.test(s)) {
      for (let i = 0; i < s.length - 1; i++) words.add(s.slice(i, i + 2))
    } else {
      words.add(s.toLowerCase())
      for (const p of s.replace(/([a-z])([A-Z])/g, '$1 $2').split(/[_$ ]/))
        if (p.length > 2) words.add(p.toLowerCase())
    }
    if (words.size >= 40) break
  }
  return [...words].filter((w) => w.length > 1 && !stop.has(w)).slice(0, 40)
}

export function excerpt(file: Document, range: CodeRange) {
  return file.lines.slice(range.start - 1, range.end).join('\n')
}

// The evidence shown in the browser is computed from the exact passages sent
// to the model. Never treat a model-supplied filename as a request to read it.
export function passages(files: Document[], query: string, requireMatch = false): Part[] {
  const words = terms(query)
  const normalized = query.slice(0, 4000).toLowerCase()
  const declaration = declaredIn(query)
  const ranked: Array<Part & { score: number }> = []
  for (const file of files) {
    const path = file.path.toLowerCase()
    const fileName = path.split('/').at(-1)!
    const pathScore = normalized.includes(path) ? 12 : normalized.includes(fileName) ? 8 : 0
    let start = 0
    while (start < file.lines.length) {
      let end = start
      let size = 0
      while (
        end < file.lines.length &&
        end - start < 32 &&
        (start === end || size + file.lines[end].length <= 2400)
      ) {
        size += file.lines[end++].length + 1
      }
      const text = file.lines.slice(start, end).join('\n')
      const lower = text.toLowerCase()
      let score = words.reduce(
        (total, w) =>
          total + (path.includes(w) ? 2 : 0) + (lower.includes(w) ? (w.length >= 5 ? 6 : 3) : 0),
        pathScore,
      )
      if (declaration?.test(text)) score += 40
      if (score > 0 && !pathScore && secondarySource.test(path)) score *= 0.35
      if (text.trim() && (!requireMatch || score > 0))
        ranked.push({ path: file.path, start: start + 1, end, text, score })
      start = end
    }
  }
  ranked.sort((a, b) => b.score - a.score || a.start - b.start)
  const results: Part[] = []
  let budget = 8000
  for (const p of ranked) {
    if (results.length === 5 || (p.score === 0 && ranked[0].score > 0)) break
    if (p.text.length > budget) continue
    budget -= p.text.length
    results.push({ path: p.path, start: p.start, end: p.end, text: p.text })
  }
  return results
}
