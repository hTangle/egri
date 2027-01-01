import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { admissible, publicName, safeContent } from './assistant-content.ts'
import { visiblePath, gitRead } from './runtime/repository.ts'
import { projectName } from './assistant-paths.ts'

const maxFile = 1024 * 1024
async function readFile(path: string) {
  const before = await lstat(path)
  if (!before.isFile() || before.nlink !== 1 || before.size > maxFile || (await realpath(path)) !== path)
    return
  const fd = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  try {
    const st = await fd.stat()
    if (
      !st.isFile() ||
      st.dev !== before.dev ||
      st.ino !== before.ino ||
      st.size !== before.size ||
      st.nlink !== 1 ||
      (await realpath(path)) !== path
    )
      return
    const bytes = Buffer.alloc(st.size + 1)
    if ((await fd.read(bytes)).bytesRead !== st.size) return
    const text = new TextDecoder('utf8', { fatal: true }).decode(bytes.subarray(0, st.size))
    if (await safeContent(text)) return text
  } finally {
    await fd.close()
  }
}

// Only copies cross the sandbox boundary. Never bind a working tree, its Git
// metadata or the installed skill, even when filtering or sandbox setup fails.
export async function withReadView(
  entries: { root: string; skill: boolean; variable: string }[],
  command: string,
  signal: AbortSignal,
  run: (views: string[], command: string) => Promise<string>,
  record?: (root: string, filtered: boolean) => void,
) {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'egri-view-')))
  let bytes = 0,
    count = 0
  try {
    const views: string[] = []
    const selected = entries.map(
      ({ root, variable }) => command.includes(variable) || command.includes(root),
    )
    for (const [i, { root, skill }] of entries.entries()) {
      signal.throwIfAborted()
      const view = join(tmp, String(i))
      await mkdir(view)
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
          const listing = await gitRead(
            base,
            ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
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
              if (!visiblePath(path) || !publicName(path) || (allowed && !allowed.has(path))) return
              const src = join(root, path)
              if (f.isDirectory()) return src
              if (
                !f.isFile() ||
                /\.(?:zip|gz|tar|png|webp|pdf|jpe?g|gif|woff2?|mp[34]|exe|wasm)$/i.test(path)
              )
                return
              if (++count > 100000) throw Error('view too large')
              const body = await readFile(src).catch(() => undefined)
              if (body === undefined) {
                filtered = true
                return
              }
              bytes += Buffer.byteLength(body)
              if (bytes > 512 * 1024 * 1024) throw Error('view too large')
              const dest = join(view, path)
              await mkdir(dirname(dest), { recursive: true })
              await writeFile(dest, body, { mode: 0o400, flag: 'wx' })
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
    const result = await run(views, command)
    return result.replaceAll(
      new RegExp(tmp.replace(/[.*+?^$()|[\]\\]/g, '\\$&') + '/(\\d+)\\b', 'g'),
      (_, index) => (entries[index] ? projectName(entries[index].root) : '[project]'),
    )
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}
