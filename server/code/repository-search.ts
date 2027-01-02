import { definitions, secondarySource } from './definitions.ts'
import { codeLimits, type SharedRepository } from '../../shared.ts'
import { indexedTree } from './source-index.ts'
import { gitRead } from '../runtime/repository.ts'
import { shareableText } from '../runtime/steps.ts'
import { relative } from 'node:path'
import { tree, readDocument, type Document } from './collection.ts'
import { passages, terms } from './search.ts'
import { snapshot } from './branches.ts'
import { fragments, literals, diagnosticPaths, diagnosticPassages } from './diagnostics.ts'
import { searchQuery } from './questions.ts'

type Trees = Map<string, Awaited<ReturnType<typeof tree>>>

// readDocument has already vetted the entire blob, including secret scanning.
// The stricter message filter also flags ordinary auth field assignments.
// In mixed files keep only independently shareable, self-contained functions.
// Everything else stays blank so citations retain their original line numbers.
function isolatedFunctions({ path, lines }: Document) {
  const visible = lines.map(() => '')
  let start = -1
  for (const [i, line] of lines.entries()) {
    if (/^(?:(?:export|default|async|pub)\s+)*(?:func|function|fn)\s+.*\{\s*$/.test(line)) {
      start = i
    } else if (start >= 0 && /^}\s*$/.test(line)) {
      if (shareableText(path, lines.slice(start, i + 1).join('\n'))) {
        for (let j = start; j <= i; j++) visible[j] = lines[j]
      }
      start = -1
    }
  }
  if (visible.some(Boolean) && shareableText(path, visible.join('\n'))) return { path, lines: visible }
}

// Search a pinned commit, then read blobs only from the filtered regular-file tree.
// No model-supplied paths, working tree, symlinks, shell or external text converters.
export async function repositorySearch(
  { directory, commit }: SharedRepository,
  query: string,
  signal: AbortSignal,
  related?: { symbols: string[]; exclude: Set<string> },
  excluded: string[] = [],
  trees: Trees = new Map(),
  filtered?: (path: string) => void,
) {
  const words =
    related?.symbols.map((s) => s.toLowerCase()) ??
    terms(query)
      .filter((w) => w.length <= 100)
      .slice(0, 24)
  if (!words.length) return []
  const key = JSON.stringify([directory, commit, excluded])
  if (!trees.has(key)) {
    trees.set(key, await indexedTree(directory, commit))
  }
  const files = trees.get(key)!
  // A parent commit may still track the former contents of a now independent
  // subproject. Never use the parent grant to read an overridden child.
  const boundaries = excluded
    .map((p) => relative(directory, p))
    .filter((p) => p && !p.startsWith('../'))
    .map((p) => p + '/')
  for (const path of files.keys())
    if (boundaries.some((prefix) => path.startsWith(prefix))) files.delete(path)
  signal.throwIfAborted()
  const names = await gitRead(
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
      ...words.flatMap((word) => ['-e', word]),
      commit,
      '--',
    ],
    12 * 1024 * 1024,
  )
  const matches = new Set(
    names
      .split('\0')
      .filter((n) => n.startsWith(commit + ':'))
      .map((n) => n.slice(commit.length + 1)),
  )
  const clues = related ? [] : fragments(query)
  const exact = related ? [] : literals(query)
  const priority = await diagnosticPaths(directory, commit, clues, files, exact)
  const declared = await definitions(directory, commit, query, signal)
  signal.throwIfAborted()
  const candidates = [...files.values()].filter((file) => !related?.exclude.has(file.path))
  const ranked = candidates
    .map((file) => {
      const path = file.path.toLowerCase()
      const score = words.reduce((n, word) => n + (path.includes(word) ? word.length : 0), 0)
      const base = priority(file.path) + score + (matches.has(file.path) ? 1 : 0)
      const named = query.toLowerCase().includes(path)
      return {
        file,
        score: base + (declared.has(file.path) ? (clues.length ? 25 : 80) : 0) + (named ? 140 : 0),
        secondary: secondarySource.test(path) && !named,
      }
    })
    .filter(({ score }) => score > 0)
    .sort(
      (a, b) =>
        b.score - (b.secondary ? 60 : 0) - (a.score - (a.secondary ? 60 : 0)) ||
        a.file.path.localeCompare(b.file.path),
    )
  const selected = []
  let remaining = codeLimits.bytes
  for (const { file } of ranked) {
    if (file.bytes > remaining) continue
    selected.push(file)
    remaining -= file.bytes
    if (selected.length === codeLimits.files) break
  }
  const docs: Document[] = []
  for (let i = 0; i < selected.length; i += 4) {
    signal.throwIfAborted()
    const batch = await Promise.allSettled(
      selected.slice(i, i + 4).map((file) => readDocument(directory, file)),
    )
    for (const [offset, r] of batch.entries()) {
      if (r.status === 'fulfilled' && shareableText(r.value.path, r.value.lines.join('\n')))
        docs.push(r.value)
      else {
        filtered?.(selected[i + offset].path)
        if (r.status === 'fulfilled') {
          const safe = isolatedFunctions(r.value)
          if (safe) docs.push(safe)
        }
      }
    }
  }
  // A compound symbol supplied on its own is a lookup, not a request for
  // anything containing one syllable of its name.
  if (!related && /^[a-zA-Z_$][\w$]*$/.test(query) && /[a-z][A-Z]|_/.test(query)) {
    return passages(docs, query, true).filter((p) => p.text.includes(query))
  }
  const diagnostic = diagnosticPassages(docs, query, clues, exact)
  if (diagnostic.length) return diagnostic
  const eligible = related
    ? docs.filter((doc) => doc.lines.some((line) => related.symbols.some((sym) => line.includes(sym))))
    : docs
  return passages(eligible, query, true).filter(
    (part) => !related || related.symbols.some((sym) => part.text.includes(sym)),
  )
}

type Evidence = { repo: SharedRepository; parts: Awaited<ReturnType<typeof repositorySearch>> }
export async function evidence(
  repos: SharedRepository[],
  query: string,
  signal: AbortSignal,
  valid: () => boolean,
  options: { required?: boolean; excluded?: string[]; filtered?: (path: string) => void } = {},
) {
  const trees: Trees = new Map()
  const found: Evidence[] = []
  const failed: string[] = []
  if (!valid()) return { sources: [], failed }
  const versions = await Promise.allSettled(repos.map((repo) => snapshot(repo, signal)))
  for (const [index, version] of versions.entries()) {
    if (!valid()) break
    if (version.status === 'rejected') {
      failed.push(repos[index].name)
      continue
    }
    const repo = version.value
    try {
      const parts = await repositorySearch(
        repo,
        searchQuery(query, repo),
        signal,
        undefined,
        options.excluded,
        trees,
        options.filtered,
      )
      if (parts.length) found.push({ repo, parts })
    } catch {
      signal.throwIfAborted()
      failed.push(repo.name)
    }
  }
  if (!valid()) return { sources: [], failed: [] }
  // Follow newly discovered identifiers only within the same version. A
  // hit in another commit must never supply missing evidence for this one.
  const linked = new Set<SharedRepository>()
  const diagnostic = fragments(query).length > 0
  const label = (r: SharedRepository) => {
    const name = (r.pinnedFrom ?? r.branch)?.split('/').at(-1)
    return name && /^v?\d+\.\d+\.\d+$/.test(name) ? name.replace(/^v/, '') : ''
  }
  const ready = versions.flatMap((v) => (v.status === 'fulfilled' ? [v.value] : []))
  const releases = new Set(ready.map(label))
  for (const release of releases) {
    const scope = ready.filter((r) => label(r) === release)
    const known = new Set(terms(query))
    let frontier = found.filter((row) => scope.includes(row.repo)).flatMap((row) => row.parts.slice(0, 2))
    for (let depth = 0; depth < 2 && frontier.length; depth++) {
      const symbols: string[] = []
      // Exact route strings can connect a web client and service without a shared symbol.
      for (const part of frontier) {
        for (const match of part.text.matchAll(
          /["'\x60](\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+){1,7})["'\x60]/g,
        )) {
          const path = match[1]
          if (
            symbols.length >= 4 ||
            path.length > 120 ||
            known.has(path.toLowerCase()) ||
            /^\/(?:usr|etc|Users|tmp|home|root|opt|var|proc|dev|data\d*)(\/|$)/i.test(path)
          )
            continue
          known.add(path.toLowerCase())
          symbols.push(path)
        }
      }
      for (const part of frontier) {
        for (const m of part.text.matchAll(/\b[A-Za-z][A-Za-z0-9_]{5,79}\b(?=\s*(?:\(|<|\{|:|,|\.|=))/g)) {
          if (symbols.length >= 12) break
          if (known.has(m[0].toLowerCase()) || !/[a-z][A-Z]|[a-z]_[a-z]/.test(m[0])) continue
          symbols.push(m[0])
          known.add(m[0].toLowerCase())
        }
      }
      if (!symbols.length) break
      frontier = []
      for (const repo of scope) {
        if (!valid()) return { sources: [], failed: [] }
        const prior = found.find((r) => r.repo === repo)
        try {
          const more = await repositorySearch(
            repo,
            symbols.join(' '),
            signal,
            {
              symbols,
              exclude: new Set(prior?.parts.map((p) => p.path)),
            },
            options.excluded,
            trees,
            options.filtered,
          )
          if (!more.length) continue
          frontier.push(...more.slice(0, 2))
          if (prior) prior.parts.splice(diagnostic ? prior.parts.length : depth + 1, 0, more[0])
          else {
            found.push({ repo, parts: more })
            linked.add(repo)
          }
        } catch {
          signal.throwIfAborted()
          if (!failed.includes(repo.name)) failed.push(repo.name)
        }
      }
    }
  }
  // Prefer specific identifiers and paths over incidental matches, reserving
  // room for each relevant repository before allocating secondary passages.
  const scored = found
    .map(({ repo, parts }) => {
      const words = terms(searchQuery(query, repo))
      const text = parts
        .map((p) => p.path + ' ' + p.text)
        .join('\n')
        .toLowerCase()
      const score = words.reduce((n, w) => n + (text.includes(w) ? w.length : 0), 0)
      return { repo, parts, score }
    })
    .sort((a, b) => b.score - a.score)
  const selected = scored
    .filter((r) => options.required || r.score >= scored[0].score * 0.5 || linked.has(r.repo))
    .slice(0, options.required ? 4 : 3)
  const sources = selected.map(({ repo }) => ({
    repository: repo.name,
    version: repo.branch ?? repo.pinnedFrom?.split('/').slice(1).join('/'),
    commit: repo.commit,
    passages: [] as Evidence['parts'],
  }))
  let remaining = options.required ? Math.max(8000, selected.length * 2400) : 8000
  const limit = options.required ? Math.max(5, selected.length * 2) : 5
  let count = 0
  for (let n = 0; n < 5; n++) {
    for (const [i, row] of selected.entries()) {
      const part = row.parts[n]
      if (!part || part.text.length > remaining || count >= limit) continue
      sources[i].passages.push(part)
      remaining -= part.text.length
      count++
    }
  }
  return { sources: valid() ? sources.filter((s) => s.passages.length) : [], failed }
}
