import { lstatSync, realpathSync, watch, type FSWatcher } from 'node:fs'
import { basename, dirname, relative, resolve, sep } from 'node:path'
import { PassThrough } from 'node:stream'
import { Problem } from '../hub.ts'

// Linux keeps watching the moved inode. Subscribe from the project down, so a
// missing or replaced directory always has a live ancestor to signal its return.
export function watchPreview(parent: string, path: string, guard: () => void, root = dirname(parent)) {
  const stream = new PassThrough()
  const parts = relative(root, parent).split(sep).filter(Boolean)
  if (parts.includes('..')) throw new Problem('目录已变化', 403)
  const names = [...parts, basename(path)].map((name) => name.normalize())
  let debounce: NodeJS.Timeout | undefined
  let watchers: FSWatcher[] = []
  let rebind = false
  function send(data: string) {
    if (stream.destroyed) return
    try {
      guard()
      if (!stream.write(data + '\n\n')) stream.destroy()
    } catch {
      stream.destroy()
    }
  }
  function invalidate(directory: boolean) {
    if (stream.destroyed) return
    rebind ||= directory
    debounce ??= setTimeout(() => {
      debounce = undefined
      if (stream.destroyed) return
      try {
        if (rebind) bind()
        send('data: changed')
      } catch {
        stream.destroy()
      }
    }, 60)
  }
  function bind() {
    rebind = false
    guard()
    const prior = watchers
    watchers = []
    try {
      let dir = root
      for (const [index, name] of names.entries()) {
        const before = lstatSync(dir, { throwIfNoEntry: false })
        if (index && !before) break
        if (!before?.isDirectory() || realpathSync(dir) !== dir) throw Error('目录已变化')
        const watcher = watch(dir, { persistent: false }, (_, filename) => {
          if (watchers[index] !== watcher || (filename && filename.normalize() !== name)) return
          invalidate(index < parts.length)
        })
        watchers.push(watcher)
        watcher.once('error', () => {
          if (watchers[index] === watcher) stream.destroy()
        })
        const after = lstatSync(dir)
        if (after.dev !== before.dev || after.ino !== before.ino || realpathSync(dir) !== dir)
          throw Error('目录已变化')
        if (index < parts.length) dir = resolve(dir, parts[index])
      }
    } finally {
      for (const watcher of prior) watcher.close()
    }
  }
  try {
    bind()
  } catch {
    for (const watcher of watchers) watcher.close()
    throw new Problem('文件监听不可用，请手动刷新', 503)
  }
  const heartbeat = setInterval(() => send(': keep-alive'), 15000).unref()
  stream.once('close', () => {
    clearInterval(heartbeat)
    clearTimeout(debounce)
    for (const watcher of watchers) watcher.close()
  })
  send('data: ready')
  return stream
}
