import { closeSync, constants, fstatSync, openSync, readSync, watch } from 'node:fs'
import { basename, dirname } from 'node:path'
import { obj, str } from './protocol.ts'
import type { Compaction } from '../../shared.ts'

const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

// Only classify errors from trusted protocol fields, never from transcript or tool text.
export function contentRefused(value: unknown) {
  return /\b(?:your input contains sensitive content|content_policy_violation|content_policy_rejection|prompt blocked by (?:a )?content filter)\b/i.test(
    str(value),
  )
}

// Optional local Gateway adapter. It sees only new lines, never loads the log
// into the session and never returns raw gateway errors or account details.
export function watchCompaction(
  file: string,
  id: string,
  receive: (rejected: boolean, at: number) => void,
) {
  const start = Date.now()
  let cursor = 0
  let inode: number | undefined
  let pending = ''
  let closed = false
  const read = (initial = false) => {
    if (closed) return
    let fd: number | undefined
    try {
      fd = openSync(file, flags)
      const st = fstatSync(fd)
      if (!st.isFile() || st.uid !== process.getuid?.()) return
      if (st.ino !== inode || st.size < cursor) {
        inode = st.ino
        cursor = 0
        pending = ''
      }
      if (initial) cursor = st.size
      const limit = 256 * 1024
      if (st.size - cursor > limit) {
        cursor = st.size - limit
        pending = ''
      }
      if (st.size <= cursor) return
      const buffer = Buffer.alloc(st.size - cursor)
      const bytes = readSync(fd, buffer, 0, buffer.length, cursor)
      cursor += bytes
      const lines = (pending + buffer.toString('utf8', 0, bytes)).split('\n')
      pending = lines.pop()!.slice(-limit)
      for (const line of lines) {
        if (closed || !line.includes(id)) continue
        let row
        try {
          row = obj(JSON.parse(line))
        } catch {
          continue
        }
        const at = Date.parse(str(row.t))
        if (
          row.agent !== 'claude' ||
          row.kind !== 'compact' ||
          row.native_session !== id ||
          !(at >= start && at <= Date.now() + 1000) ||
          typeof row.status !== 'number' ||
          row.status < 400
        )
          continue
        const denied = contentRefused(row.err) || contentRefused(row.err_type)
        if (denied || !row.handed_on) receive(denied, at)
      }
    } catch {
      // Log disabled, rotated or unreadable. The CLI still reports native status.
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  }
  try {
    const watcher = watch(dirname(file), { persistent: false }, (_, name) => {
      if (!name || name === basename(file)) read()
    })
    const stop = () => {
      closed = true
      watcher.close()
      pending = ''
    }
    watcher.on('error', stop)
    read(true)
    return stop
  } catch {
    return undefined
  }
}

// Prior versions saved no compact status. Read at most the last 512 KiB on
// demand, and only attribute a terminal sequence within one interrupted call.
export function interruptedCompact(
  file: string,
  id: string,
  from: number,
  to: number,
): Compaction | undefined {
  let fd: number | undefined
  try {
    fd = openSync(file, flags)
    const st = fstatSync(fd)
    if (!st.isFile() || st.uid !== process.getuid?.() || !id || !(from > 0 && to >= from)) return
    const length = Math.min(st.size, 512 * 1024)
    const buf = Buffer.alloc(length)
    if (readSync(fd, buf, 0, length, st.size - length) !== length) return
    const lines = buf.toString('utf8').split('\n')
    if (length < st.size) lines.shift()
    let boundary = length === st.size
    let count = 0,
      first = 0,
      end = 0,
      denied = false
    for (const line of lines) {
      if (!line.includes(id)) continue
      const row = obj(JSON.parse(line))
      if (row.agent !== 'claude' || row.native_session !== id || row.handed_on) continue
      const at = Date.parse(str(row.t))
      if (!Number.isFinite(at)) return
      if (at > to) continue
      if (at < from || row.kind !== 'compact' || row.status === 200) {
        first = count = end = 0
        denied = false
        boundary = true
        continue
      }
      if (
        typeof row.ms !== 'number' ||
        row.ms < 0 ||
        typeof row.status !== 'number' ||
        row.status < 400 ||
        at < first
      )
        return
      if (!count) first = at
      end = at + row.ms
      count++
      denied ||= contentRefused(row.err) || contentRefused(row.err_type)
    }
    if (!boundary || !count || !denied || end > to + 1000) return
    return {
      state: 'interrupted',
      historical: true,
      elapsedMs: end - first,
      retries: count - 1,
      reason: '压缩期间，上游曾以输入包含敏感内容为由拒绝请求。',
    }
  } catch {
    return
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}
