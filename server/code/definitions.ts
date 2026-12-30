import { gitRead } from '../runtime/repository.ts'

// Only identifier tokens reach the ERE. Rank across the full, fixed Git tree
// before the byte budget can be consumed by callers and generated examples.
export function identifiers(query: string) {
  return [...new Set(query.match(/\b[a-zA-Z][a-zA-Z0-9_]{3,79}\b/g) ?? [])]
    .filter((s) => !['function', 'const', 'return', 'from', 'class', 'import', 'export'].includes(s))
    .sort((a, b) => Number(/[a-z][A-Z]|_/.test(b)) - Number(/[a-z][A-Z]|_/.test(a)) || b.length - a.length)
    .slice(0, 12)
}

function definitionPattern(names: string[]) {
  const id = '(' + names.join('|') + ')'
  return (
    '(^|[^a-zA-Z0-9_])((func( +\\([^)]+\\))?|function|class|interface|type|def|fn|struct|enum|const|let|var|trait|record|object) +' +
    id +
    '([^a-zA-Z0-9_]|$)|' +
    id +
    ' *\\([^()]*\\) *[{:])'
  )
}
export async function definitions(directory: string, commit: string, query: string, signal: AbortSignal) {
  const names = identifiers(query)
  const declared = new Set<string>()
  if (names.length) {
    const output = await gitRead(
      directory,
      [
        'grep',
        '--no-textconv',
        '--threads=2',
        '-I',
        '-l',
        '-z',
        '-E',
        '-e',
        definitionPattern(names),
        commit,
        '--',
      ],
      12 * 1024 * 1024,
    )
    signal.throwIfAborted()
    for (const row of output.split('\0'))
      if (row.startsWith(commit + ':')) declared.add(row.slice(commit.length + 1))
  }
  return declared
}
export function declaredIn(query: string) {
  const names = identifiers(query)
  return names.length ? new RegExp(definitionPattern(names)) : undefined
}
export const secondarySource =
  /(?:^|\/)(?:tests?|__tests__|docs?|examples?|fixtures?|mocks?|vendor)(?:\/|$)|(?:[._-](?:test|spec)\.|\.(?:mdx?|rst)$)/i
