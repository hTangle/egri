import { lstat, mkdir, mkdtemp, readdir, realpath, rm, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { admissible, publicName, readSnapshot, safeContent } from './assistant-content.ts'
import { visiblePath, gitRead } from './runtime/repository.ts'
import { projectName } from './assistant-paths.ts'

// Private to one assistant turn, including when the CLI process is reused.
// Only reuse an already screened copy while the file identity and scope match.
export class ReadViewCache {
  dir?: string
  scope?: string
  pending?: Promise<void>
  versions = new Map<string, string>()
  async close() {
    await this.pending
    await this.clear()
  }
  async clear() {
    const dir = this.dir
    this.dir = undefined
    this.versions.clear()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
}

async function version(file: string) {
  const st = await lstat(file, { bigint: true })
  if (!st.isFile() || st.nlink !== 1n || st.size > 1048576n || (await realpath(file)) !== file) return
  return [st.dev, st.ino, st.size, st.ctimeNs, st.mtimeNs].join(':')
}

// Only copies cross the sandbox boundary. Never bind a working tree, its Git
// metadata or the installed skill, even when filtering or sandbox setup fails.
export async function withReadView(
  entries: { root: string; skill: boolean; variable: string }[],
  command: string,
  signal: AbortSignal,
  run: (views: string[], command: string) => Promise<string>,
  record?: (root: string, filtered: boolean) => void,
  cache?: ReadViewCache,
  paths?: string[],
) {
  const state = cache ?? new ReadViewCache()
  if (state.pending) throw Error('view in use')
  let release!: () => void
  state.pending = new Promise<void>((resolve) => {
    release = resolve
  })
  let ok = false
  const next = new Map<string, string>()
  let bytes = 0,
    count = 0
  try {
    const views: string[] = []
    const selected = entries.map(
      ({ root, variable }) => command.includes(variable) || command.includes(root),
    )
    const scope = JSON.stringify([entries, selected, paths])
    if (scope !== state.scope) await state.clear()
    state.scope = scope
    const tmp = (state.dir ??= await realpath(await mkdtemp(join(tmpdir(), 'egri-view-'))))
    for (const [i, { root, skill }] of entries.entries()) {
      signal.throwIfAborted()
      const view = join(tmp, String(i))
      await mkdir(view, { recursive: true })
      views.push(view)
      // Relative paths use the first root. Other roots are materialized on explicit reference.
      if (!selected[i] && (i || selected.some(Boolean))) continue
      if (!admissible(root, skill)) throw Error('resource unavailable')
      let filtered = false
      async function copy(base: string, relative: string, allowed?: Set<string>): Promise<void> {
        signal.throwIfAborted()
        if (!admissible(base, skill) || base === tmp) return
        const files = await readdir(base, { withFileTypes: true })
        const git = files.find((f) => f.name === '.git')
        if (git) {
          if (!git.isDirectory() && !git.isFile()) return
          const scope =
            !skill && paths && !paths.some((p) => relative === p || relative.startsWith(p + '/'))
              ? paths
                  .filter((p) => !relative || p.startsWith(relative + '/'))
                  .map((p) => (relative ? p.slice(relative.length + 1) : p))
              : []
          const listing = await gitRead(
            base,
            ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...scope],
            12 * 1024 * 1024,
          )
          allowed = new Set()
          for (const path of listing.split('\0')) {
            if (!visiblePath(path)) continue
            let part = join(relative, path)
            while (part !== '.' && !allowed.has(part)) {
              allowed.add(part)
              part = dirname(part)
            }
          }
        }
        for (let j = 0; j < files.length; j += 12) {
          signal.throwIfAborted()
          const batch = await Promise.allSettled(
            files.slice(j, j + 12).map(async (f) => {
              const path = join(relative, f.name)
              if (
                !skill &&
                paths &&
                !paths.some((p) => path === p || path.startsWith(p + '/') || p.startsWith(path + '/'))
              )
                return
              if (!visiblePath(path) || !publicName(path) || (allowed && !allowed.has(path))) return
              const src = join(root, path)
              if (f.isDirectory()) return src
              if (
                !f.isFile() ||
                /\.(?:zip|gz|tar|png|webp|pdf|jpe?g|gif|woff2?|mp[34]|exe|wasm)$/i.test(path)
              )
                return
              if (++count > 100000) throw Error('view too large')
              const dest = join(view, path)
              const stamp = await version(src).catch(() => undefined)
              if (stamp && state.versions.get(dest) === stamp) {
                bytes += Number(stamp.split(':')[2])
                if (bytes > 512 * 1024 * 1024) throw Error('view too large')
                next.set(dest, stamp)
                return
              }
              const body = stamp && (await readSnapshot(src).catch(() => undefined))
              if (
                !stamp ||
                body === undefined ||
                !(await safeContent(body)) ||
                stamp !== (await version(src))
              ) {
                filtered = true
                return
              }
              bytes += Buffer.byteLength(body)
              if (bytes > 512 * 1024 * 1024) throw Error('view too large')
              if (state.versions.has(dest)) await unlink(dest)
              await mkdir(dirname(dest), { recursive: true })
              await writeFile(dest, body, { mode: 0o400, flag: 'wx' })
              next.set(dest, stamp)
            }),
          )
          for (const item of batch) {
            if (item.status === 'rejected') throw item.reason
            if (item.value)
              await copy(item.value, join(relative, item.value.slice(base.length + 1)), allowed)
          }
        }
      }
      await copy(root, '')
      if (!admissible(root, skill)) throw Error('resource unavailable')
      record?.(root, filtered)
      command = command.replaceAll(root, () => view)
    }
    // Remove deletions, newly ignored files, private subtrees and replacements
    // that failed the content check before exposing the view again.
    const prune = new Set<string>()
    for (const file of state.versions.keys())
      if (!next.has(file)) {
        await unlink(file)
        for (let dir = dirname(file); !views.includes(dir) && dir.startsWith(tmp + '/'); dir = dirname(dir))
          prune.add(dir)
      }
    for (const dir of [...prune].sort((a, b) => b.length - a.length)) {
      await rmdir(dir).catch((error) => {
        if (error.code !== 'ENOTEMPTY') throw error
      })
    }
    state.versions = next
    signal.throwIfAborted()
    const result = await run(views, command)
    ok = true
    return result.replaceAll(
      new RegExp(tmp.replace(/[.*+?^$()|[\]\\]/g, '\\$&') + '/(\\d+)\\b', 'g'),
      (_, index) => (entries[index] ? projectName(entries[index].root) : '[project]'),
    )
  } finally {
    try {
      if (!cache || !ok) await state.clear()
    } finally {
      state.pending = undefined
      release()
    }
  }
}
