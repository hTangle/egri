import { randomUUID } from 'node:crypto'
import {
  constants,
  closeSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { dirname, join, parse } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import type { DatabaseSync } from 'node:sqlite'
import { createPatch } from 'diff'
import { ensure } from '../hub.ts'
import { credential } from './steps.ts'
import { visiblePath, gitRead } from './repository.ts'
import type { TurnFile, TurnFilePreview } from '../../shared.ts'

type File = { body: string; mode: number }
type Scan = {
  files: Map<string, File>
  seen: Set<string>
  ignored: Set<string>
  complete: boolean
  partial: boolean
  root: string
}
type Pair = { before: File | null; after: File | null; root: string; overlap: boolean }
type Capture = { dir: string; overlap: boolean; before?: Scan }
const maxFile = 256 * 1024,
  maxFiles = 4000,
  maxBytes = 24 * 1024 * 1024
const stale = '文件、权限或目录已变化，未覆盖当前内容。请重新核对差异。'
const identity = (s: { dev: number; ino: number }) => s.dev + ':' + s.ino
const comparable = (s: { isFile(): boolean; size: number; nlink: number; mode: number }) =>
  s.isFile() && s.nlink === 1 && s.size <= maxFile && !(s.mode & 0o7000)
function read(bytes: Buffer, mode: number): File | undefined {
  if (bytes.length > maxFile || bytes.includes(0)) return
  const body = bytes.toString('utf8')
  if (credential.test(body) || !Buffer.from(body).equals(bytes)) return
  return { body, mode: mode & 0o777 }
}
const equal = (a: File | null, b: File | null) => a?.body === b?.body && a?.mode === b?.mode
export function overlaps(a: string, b: string) {
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/')
}

async function scan(dir: string): Promise<Scan> {
  const root = identity(await lstat(dir))
  const result: Scan = {
    root,
    files: new Map(),
    seen: new Set(),
    ignored: new Set(),
    complete: true,
    partial: false,
  }
  const deadline = Date.now() + 2500
  const paths: string[] = []
  const visit = async (folder: string, prefix: string, depth: number): Promise<void> => {
    if (depth > 24 || Date.now() > deadline || paths.length >= maxFiles) {
      result.complete = false
      return
    }
    const children = await readdir(folder, { withFileTypes: true })
    if (children.some((c) => c.name === '.git')) {
      // Remember ignored names only. A change to .gitignore must never turn a
      // pre-existing ignored file into a candidate for deletion.
      const ignored = await gitRead(folder, [
        'ls-files',
        '--others',
        '--ignored',
        '--exclude-standard',
        '--directory',
        '-z',
      ])
      for (const name of ignored.split('\0')) if (name) result.ignored.add(prefix + name.replace(/\/$/, ''))
      const tracked = await gitRead(folder, [
        'ls-files',
        '--cached',
        '--others',
        '--exclude-standard',
        '-z',
      ])
      for (const name of tracked.split('\0')) {
        if (!name || !visiblePath(prefix + name)) continue
        if (paths.length >= maxFiles) {
          result.complete = false
          return
        }
        paths.push(prefix + name)
      }
      return
    }
    for (const c of children) {
      const path = prefix + c.name
      if (!visiblePath(path)) continue
      if (c.isSymbolicLink()) {
        result.ignored.add(path)
        continue
      }
      if (paths.length >= maxFiles || Date.now() > deadline) {
        result.complete = false
        return
      }
      if (c.isDirectory()) await visit(join(folder, c.name), path + '/', depth + 1)
      else paths.push(path)
    }
  }
  await visit(dir, '', 0)
  let bytes = 0
  for (let i = 0; i < paths.length; i += 12) {
    if (Date.now() > deadline || bytes > maxBytes) {
      result.complete = false
      break
    }
    await Promise.all(
      paths.slice(i, i + 12).map(async (path) => {
        const name = join(dir, path)
        result.seen.add(path)
        try {
          const stat = await lstat(name)
          if (!comparable(stat) || (await realpath(name)) !== name) {
            result.partial = true
            return
          }
          const fd = await open(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
          try {
            const check = await fd.stat()
            if (!comparable(check) || identity(check) !== identity(stat)) {
              result.partial = true
              return
            }
            const buffer = Buffer.alloc(check.size + 1)
            if (
              (await fd.read(buffer, 0, buffer.length, 0)).bytesRead !== check.size ||
              (await fd.stat()).ctimeMs !== check.ctimeMs
            ) {
              result.partial = true
              return
            }
            const file = read(buffer.subarray(0, check.size), check.mode)
            if (!file) {
              result.partial = true
              return
            }
            result.files.set(path, file)
            bytes += check.size
          } finally {
            await fd.close()
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') result.seen.delete(path)
          else result.partial = true
        }
      }),
    )
  }
  return result
}

// Read and recheck synchronously at confirmation, without yielding to another Egri request.
function current(dir: string, path: string, root: string): File | null {
  const file = join(dir, path)
  ensure(visiblePath(path) && identity(lstatSync(dir)) === root && realpathSync(dir) === dir, stale, 409)
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return null
  ensure(comparable(stat) && realpathSync(file) === file, stale, 409)
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const value = read(readFileSync(fd), stat.mode)
    ensure(value, stale, 409)
    return value
  } finally {
    closeSync(fd)
  }
}

function restore(dir: string, path: string, pair: Pair, verify?: () => void) {
  const file = join(dir, path),
    parent = dirname(file)
  const check = () =>
    ensure(realpathSync(parent) === parent && equal(current(dir, path, pair.root), pair.after), stale, 409)
  check()
  if (!pair.before) return unlinkSync(file)
  const temp = join(parent, '.egri-' + randomUUID())
  const fd = openSync(temp, 'wx', 0o600)
  try {
    try {
      writeFileSync(fd, pair.before.body)
      fchmodSync(fd, pair.before.mode)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    check()
    verify?.()
    renameSync(temp, file)
  } finally {
    try {
      unlinkSync(temp)
    } catch {
      /* already renamed */
    }
  }
}

// Saving uses the exact revision returned by the preview. The temporary
// file is in the destination directory, then the target is checked again.
export function saveDocument(dir: string, path: string, version: string, text: string) {
  ensure(visiblePath(path), '该文件不允许在线编辑', 403)
  const root = identity(lstatSync(dir))
  const target = join(dir, path)
  const before = current(dir, path, root)
  ensure(before, '文件已移动或无法安全编辑', 409)
  const revision = () => {
    const s = lstatSync(target, { bigint: true })
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join('-')
  }
  ensure(revision() === version, stale, 409)
  const bom = before.body.startsWith('\uFEFF') ? '\uFEFF' : ''
  const eol = before.body.includes('\r\n') && !/(^|[^\r])\n/.test(before.body) ? '\r\n' : '\n'
  const next = read(Buffer.from(bom + text.replace(/\r?\n/g, eol)), before.mode)
  ensure(next, '仅可保存不含凭据的 UTF-8 文本，最大 256 KiB', 400)
  if (!equal(next, before))
    restore(dir, path, { before: next, after: before, root, overlap: false }, () =>
      ensure(revision() === version, stale, 409),
    )
  return { ok: true }
}

export class TurnFiles {
  private db: DatabaseSync
  private active = new Set<Capture>()
  constructor(db: DatabaseSync) {
    this.db = db
    db.exec(`CREATE TABLE IF NOT EXISTS turn_files (
      session TEXT, turn TEXT, created INTEGER, path TEXT, version TEXT, json TEXT,
      PRIMARY KEY(session,turn,path));
      CREATE INDEX IF NOT EXISTS turn_files_age ON turn_files(created)`)
    this.prune()
  }
  private prune() {
    this.db.prepare('DELETE FROM turn_files WHERE created < ?').run(Date.now() - 7 * 86400000)
    this.db.exec(`DELETE FROM turn_files WHERE rowid IN (SELECT rowid FROM
      (SELECT rowid, sum(length(CAST(json AS BLOB))) OVER(ORDER BY created DESC,rowid DESC) AS total,
       row_number() OVER (ORDER BY created DESC,rowid DESC) AS n FROM turn_files)
      WHERE total>67108864 OR n>500)`)
  }
  async begin(dir: string) {
    const capture: Capture = { dir, overlap: false }
    for (const running of this.active)
      if (overlaps(dir, running.dir)) running.overlap = capture.overlap = true
    this.active.add(capture)
    try {
      if (
        dir !== parse(dir).root &&
        dir !== homedir() &&
        dir !== realpathSync(tmpdir()) &&
        (await realpath(dir)) === dir
      )
        capture.before = await scan(dir)
    } catch {
      /* A failed snapshot must never block a turn. */
    }
    return capture
  }
  matches(dir: string, session: string, turn: string) {
    for (const row of this.db
      .prepare('SELECT path,json FROM turn_files WHERE session=? AND turn=?')
      .iterate(session, turn)) {
      const pair = JSON.parse(String(row.json)) as Pair
      if (pair.overlap || !equal(current(dir, String(row.path), pair.root), pair.after)) return false
    }
    return true
  }
  async settle(c: Capture, session: string, turn: string, continuing = false) {
    try {
      const a = c.before
      if (!a) return '本轮未能记录文件快照'
      const b = await scan(c.dir)
      if (a.root !== b.root) return '目录已变化，无法记录本轮差异'
      let partial = a.partial || b.partial || !a.complete || !b.complete
      const rows = [] as { path: string; json: string }[]
      let bytes = 0
      for (const path of new Set([...a.files.keys(), ...b.files.keys()])) {
        const before = a.files.get(path) ?? null,
          after = b.files.get(path) ?? null
        if (equal(before, after)) continue
        if (
          !before &&
          path.split('/').some((_, i, parts) => a.ignored.has(parts.slice(0, i + 1).join('/')))
        )
          continue
        if ((!before && (!a.complete || a.seen.has(path))) || (!after && (!b.complete || b.seen.has(path))))
          continue
        // Git ignore rules may have changed. Never treat a still-present file as deleted.
        if (!after && lstatSync(join(c.dir, path), { throwIfNoEntry: false })) continue
        const json = JSON.stringify({ before, after, root: a.root, overlap: c.overlap })
        bytes += Buffer.byteLength(json)
        if (bytes > 8 * 1024 * 1024 || rows.length >= 100) {
          partial = true
          break
        }
        rows.push({ path, json })
      }
      // A continuation belongs to the same turn. Keep its original undo point and
      // invalidate previous preview handles, including when the last edit undoes a change.
      if (continuing) {
        const previous = this.db.prepare(
          'SELECT json FROM turn_files WHERE session=? AND turn=? AND path=?',
        )
        for (const row of rows) {
          const prior = previous.get(session, turn, row.path)
          if (!prior) continue
          const first = JSON.parse(String(prior.json)) as Pair
          const last = JSON.parse(row.json) as Pair
          if (first.root !== last.root || !equal(first.after, last.before)) return '文件快照未完整保存'
          row.json = equal(first.before, last.after)
            ? ''
            : JSON.stringify({ ...last, before: first.before, overlap: first.overlap || last.overlap })
        }
      }
      const put = this.db.prepare('INSERT OR REPLACE INTO turn_files VALUES(?,?,?,?,?,?)')
      const now = Date.now()
      for (const { path, json } of rows) {
        if (json) put.run(session, turn, now, path, randomUUID(), json)
        else
          this.db
            .prepare('DELETE FROM turn_files WHERE session=? AND turn=? AND path=?')
            .run(session, turn, path)
      }
      if (rows.length) this.prune()
      return partial ? '本轮仅记录了部分文件，已跳过不可读、超限或敏感内容' : undefined
    } catch {
      return '文件快照未完整保存'
    } finally {
      this.active.delete(c)
    }
  }
  list(session: string): TurnFile[] {
    return this.db
      .prepare(
        `SELECT turn,created,path,version,json_extract(json,'$.overlap') AS concurrent,
      CASE WHEN json_type(json,'$.before')='null' THEN '新增' WHEN json_type(json,'$.after')='null' THEN '删除' ELSE '修改' END AS kind
      FROM turn_files WHERE session=? AND created>=? ORDER BY created DESC,path`,
      )
      .all(session, Date.now() - 7 * 86400000) as unknown as TurnFile[]
  }
  group(session: string, dir: string, turn: string, versions: string[], apply: boolean) {
    const selected = this.list(session).filter((r) => r.turn === turn)
    const ids = new Set(versions)
    ensure(
      selected.length > 0 && selected.length === ids.size && selected.every((r) => ids.has(r.version)),
      '快照清单已变化，请刷新后核对',
      409,
    )
    const folded = new Set(selected.map((r) => r.path.normalize('NFC').toLowerCase()))
    ensure(folded.size === selected.length, '文件名存在大小写或规范化冲突，请单独核对', 409)
    const previews = selected.map((r) => ({ ...r, ...this.inspect(session, dir, r.version, false) }))
    const restored: string[] = []
    if (apply) {
      ensure(!previews.some((p) => p.reason), '已有文件变化或快照不可恢复，未改动文件。请重新预览', 409)
      for (const item of selected) {
        try {
          this.inspect(session, dir, item.version, true)
          restored.push(item.path)
        } catch {
          return { restored, remaining: selected.slice(restored.length).map((r) => r.path) }
        }
      }
    }
    return { restored, remaining: [] as string[], previews: apply ? undefined : previews }
  }
  inspect(session: string, dir: string, version: string, apply: boolean): TurnFilePreview {
    const row = this.db
      .prepare('SELECT path,json FROM turn_files WHERE session=? AND version=? AND created>=?')
      .get(session, version, Date.now() - 7 * 86400000)
    ensure(row, '快照已失效，请刷新', 409)
    const pair = JSON.parse(String(row.json)) as Pair
    const path = String(row.path)
    let reason = ''
    try {
      if (pair.overlap) reason = '本轮有其他会话同时使用该目录，只可查看'
      else if (!equal(current(dir, path, pair.root), pair.after)) reason = stale
      else if (!pair.after && realpathSync(dirname(join(dir, path))) !== dirname(join(dir, path)))
        reason = stale
    } catch {
      reason = stale
    }
    if (apply) {
      ensure(!reason, reason, 409)
      try {
        restore(dir, path, pair)
      } catch {
        ensure(false, '恢复失败，请核对文件内容和目录权限', 409)
      }
      this.db.prepare('DELETE FROM turn_files WHERE session=? AND version=?').run(session, version)
      return { diff: '' }
    }
    const patch = createPatch(path, pair.before?.body ?? '', pair.after?.body ?? '', '轮次前', '轮次后', {
      timeout: 150,
    })
    return {
      diff: patch?.length && patch.length <= 512000 ? patch : '差异过大，无法预览',
      reason: reason || (!patch || patch.length > 512000 ? '请手动核对该文件' : undefined),
    }
  }
}
