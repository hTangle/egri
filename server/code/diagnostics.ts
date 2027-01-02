import { dirname } from 'node:path'
import { gitRead } from '../runtime/repository.ts'
import type { Document } from './collection.ts'
import { terms } from './search.ts'

const quoted = /[【“「"`《]([^】”」"`》\n]{4,300})[】”」"`》]/gu

// Preserve a diagnostic as a single fixed string before tokenizing it.
// Tool queries often contain just the message, without quotation marks.
export function literals(query: string) {
  const values = Array.from(query.matchAll(quoted), (m) => m[1])
  if (!values.length) {
    if (/\S\s+\S/u.test(query)) values.push(query)
    for (const match of query.matchAll(/(?:^|\s)(\/[\w./-]+)/g)) values.push(match[1])
  }
  return [...new Set(values.map((v) => v.trim().toLowerCase()))]
    .filter((v) => v.length >= 4 && v.length <= 300 && !/[\0\r\n]/.test(v))
    .slice(0, 8)
}

// A short literal from an error is usually more discriminating than
// filenames containing a popular component name. Match overlapping fragments
// so that a paraphrase does not have to reproduce the diagnostic verbatim.
export function fragments(query: string) {
  const fragments = new Set<string>()
  for (const m of query.matchAll(quoted)) {
    for (const [part] of m[1].matchAll(/[\p{Script=Han}]{4,}|[a-zA-Z_0-9.-]{5,}/gu)) {
      if (/^[\p{Script=Han}]/u.test(part)) {
        for (let i = 0; i <= part.length - 4 && fragments.size < 24; i++)
          fragments.add(part.slice(i, i + 4))
      } else if (part.length <= 100) fragments.add(part.toLowerCase())
    }
  }
  return [...fragments].slice(0, 24)
}

const secondary =
  /(?:^|\/)(?:tests?|__tests__|docs?|examples?|fixtures?)(?:\/|$)|(?:[._-](?:test|spec)\.|\.(?:mdx?|rst)$)/i

export async function diagnosticPaths(
  directory: string,
  commit: string,
  clues: string[],
  allowed: Map<string, unknown>,
  exact: string[],
) {
  const matches = new Set<string>()
  const nearby = new Set<string>()
  async function locate(needles: string[]) {
    if (!needles.length) return
    const result = await gitRead(
      directory,
      [
        'grep',
        '--no-textconv',
        '--threads=2',
        '-I',
        '-i',
        '-F',
        '-l',
        '-z',
        ...needles.flatMap((w) => ['-e', w]),
        commit,
        '--',
      ],
      12 * 1024 * 1024,
    )
    for (const row of result.split('\0')) {
      if (!row.startsWith(commit + ':')) continue
      const path = row.slice(commit.length + 1)
      if (!allowed.has(path)) continue
      matches.add(path)
      if (!secondary.test(path)) nearby.add(dirname(path))
    }
  }
  await locate(exact)
  const literal = matches.size > 0
  if (!literal) await locate(clues)
  return (path: string) =>
    (matches.has(path) ? (literal && !secondary.test(path) ? 500 : 100) : 0) +
    (nearby.has(dirname(path)) ? 30 : 0) -
    (nearby.size && secondary.test(path) ? 110 : 0)
}

// Expand around the exact throw site and nearby operation definitions. Use
// only the already filtered documents, preserving the evidence byte budget.
export function diagnosticPassages(docs: Document[], query: string, clues: string[], exact: string[]) {
  if (!clues.length && !exact.length) return []
  const words = terms(query)
  const actions = words.filter((w) =>
    ['delete', 'remove', 'create', 'update', 'upload', 'download', 'publish', 'restore', 'save'].includes(
      w,
    ),
  )
  const declaration = /^\s*(?:func |def |function |export |public |private |async |static )/
  const sites = docs
    .flatMap((doc) => {
      if (secondary.test(doc.path)) return []
      const rows = doc.lines.map((line, at) => {
        const text = line.toLowerCase()
        const hits = exact.some((v) => text.includes(v))
          ? clues.length + 1
          : clues.filter((w) => text.includes(w)).length
        const wordsHit = words.filter((w) => text.includes(w)).length
        const action = actions.some((w) => text.includes(w))
        const score =
          hits * 100 + wordsHit * 3 + (action ? 5 : 0) + (declaration.test(line) && action ? 8 : 0)
        return { doc, at, hits, score, kind: 'match' as 'match' | 'caller' | 'helper' }
      })
      return rows
        .filter((r) => r.hits || r.score >= 11)
        .sort((a, b) => b.score - a.score)
        .slice(0, 4)
    })
    .sort((a, b) => b.score - a.score)
  const first = sites[0]
  if (!first?.hits) return []
  for (const site of sites) if (dirname(site.doc.path) === dirname(first.doc.path)) site.score += 12
  sites.sort((a, b) => b.score - a.score)
  // Look for callers of the related operation and definitions of helpers
  // used by both paths, even if they occur much later in the same file.
  const roots = [
    first,
    sites.find((r) => r.doc !== first.doc && declaration.test(r.doc.lines[r.at])),
  ].filter((r) => !!r)
  const names = (line: string) => Array.from(line.matchAll(/\b([a-zA-Z_]\w{5,79})\s*\(/g), (m) => m[1])
  const operations = new Set<string>()
  const common = new Map<string, number>()
  for (const root of roots) {
    const near = root.doc.lines.slice(Math.max(0, root.at - 12), root.at + 24)
    if (declaration.test(root.doc.lines[root.at]))
      for (const sym of names(root.doc.lines[root.at])) operations.add(sym)
    for (const sym of new Set(names(near.join('\n')))) common.set(sym, (common.get(sym) ?? 0) + 1)
  }
  for (const doc of docs) {
    if (secondary.test(doc.path) || dirname(doc.path) !== dirname(first.doc.path)) continue
    doc.lines.forEach((line, at) => {
      if (roots.some((root) => root.doc === doc && Math.abs(at - root.at) < 32)) return
      const syms = names(line)
      const caller = syms.some((name) => operations.has(name))
      const helper = declaration.test(line) && syms.some((name) => (common.get(name) ?? 0) > 1)
      if (caller || helper)
        sites.push({ doc, at, hits: 0, score: caller ? 92 : 90, kind: caller ? 'caller' : 'helper' })
    })
  }
  const found: { path: string; start: number; end: number; text: string }[] = []
  let budget = 8000
  const order = [...roots, ...sites.sort((a, b) => b.score - a.score)]
  for (const site of order) {
    const { doc, at } = site
    if (
      found.some(
        (p) =>
          p.path === doc.path &&
          ((site.kind === 'match' && !site.hits) || (at >= p.start - 12 && at <= p.end + 12)),
      )
    )
      continue
    let lo = at,
      hi = at + 1
    const cap = Math.min(budget, site.kind === 'helper' ? 1000 : 2100)
    let size = doc.lines[at].length
    if (size > cap) continue
    // An error return often comes after the conditions that explain it.
    // Include its enclosing declaration when it fits the existing budget.
    if (site.hits > clues.length) {
      const start = doc.lines
        .slice(Math.max(0, at - 40), at + 1)
        .findLastIndex((line) => declaration.test(line))
      if (start >= 0) {
        const from = Math.max(0, at - 40) + start
        const length = doc.lines.slice(from, hi).join('\n').length
        if (length <= cap) {
          lo = from
          size = length
        }
      }
    }
    while (hi - lo < 48) {
      const before =
        lo > 0 && (at - lo < (hi - at) * (site.kind === 'caller' ? 1.5 : 0.45) || hi === doc.lines.length)
      if (!before && hi >= doc.lines.length) break
      const next = before ? lo - 1 : hi
      size += doc.lines[next].length + 1
      if (size > cap) break
      if (before) lo--
      else hi++
    }
    const text = doc.lines.slice(lo, hi).join('\n')
    budget -= text.length
    found.push({ path: doc.path, start: lo + 1, end: hi, text })
    if (found.length === 5 || budget < 250) break
  }
  return found
}
