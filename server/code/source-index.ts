import { gitRead, gitRoot, visiblePath } from '../runtime/repository.ts'
import { repositoryIdentity } from './projects.ts'
import { tree } from './collection.ts'

type Files = Awaited<ReturnType<typeof tree>>
type Snapshot = { commit: string; files: Files }
const index = new Map<string, Snapshot>()
// Bounded process-local metadata only. No source text, search results or grants are cached.
const maxEntries = 60000

async function update(directory: string, commit: string, previous?: Snapshot) {
  if (previous?.commit === commit) return previous.files
  if (previous) {
    try {
      const raw = await gitRead(directory, [
        'diff-tree',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        '-rz',
        '--name-only',
        previous.commit,
        commit,
        '--',
      ])
      const changes = raw.split('\0').filter(visiblePath)
      if (changes.length <= 256 && raw.length < 24000) {
        const files = new Map(previous.files)
        for (const path of changes) files.delete(path)
        if (changes.length) {
          for (const [path, entry] of await tree(directory, commit, changes)) files.set(path, entry)
        }
        return files
      }
    } catch {
      // A shallow clone, garbage collection or an oversized delta can invalidate the base.
    }
  }
  return tree(directory, commit)
}

export async function indexedTree(directory: string, commit: string) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw Error('提交无效')
  await gitRoot(directory)
  const identity = repositoryIdentity(directory)
  const key = JSON.stringify([directory, identity])
  const files = await update(directory, commit, index.get(key))
  if (repositoryIdentity(directory) !== identity) throw Error('项目已变化')
  index.delete(key)
  if (files.size <= maxEntries) {
    index.set(key, { commit, files })
    let n = 0
    for (const entry of index.values()) n += entry.files.size
    for (const [k, entry] of index) {
      if (n <= maxEntries && index.size <= 32) break
      index.delete(k)
      n -= entry.files.size
    }
  }
  // Per-request exclusions must never mutate the index, even with concurrent queries.
  return new Map(files)
}
