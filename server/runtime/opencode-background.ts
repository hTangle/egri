import {
  constants,
  closeSync,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
  watch,
  type FSWatcher,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { str, obj, type Channel, type NativeTask } from './protocol.ts'
import { taskText } from './steps.ts'

type Entry = { task: NativeTask; notification: string; project: string; child?: string }

// Never open a location supplied by a tool or the model. Only a shell registered
// by this exact native session can be resolved inside OpenCode's own store.
function shellTail(root: string, project: string, id: string) {
  if (!/^(?:[a-f0-9]{40,64}|global)$/.test(project) || !/^sh_[\w-]{1,140}$/.test(id)) return
  let fd: number | undefined
  try {
    const path = join(root, 'shell', project, id + '.out')
    if (realpathSync(path) !== path) return
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = fstatSync(fd)
    if (!info.isFile() || info.nlink !== 1 || realpathSync(path) !== path) return
    const current = statSync(path)
    if (current.dev !== info.dev || current.ino !== info.ino) return
    const buf = Buffer.alloc(Math.min(info.size, 8192))
    const length = readSync(fd, buf, 0, buf.length, info.size - buf.length)
    return {
      bytes: info.size,
      truncated: info.size > length,
      output: taskText(buf.toString('utf8', 0, length)),
    }
  } catch {
    return
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

// ACP reports the launch, not the exit. OpenCode v2 consumes the job row,
// appends its synthetic result, and may run a continuation before the next idle.
export class OpenCodeJobs {
  private root = ''
  private db?: DatabaseSync
  private inbox = false
  private watcher?: FSWatcher
  private retry?: NodeJS.Timeout
  private scheduled?: NodeJS.Timeout
  private jobs = new Map<string, Entry>()
  private settled = new Set<string>()
  private lastResult = 0
  private end?: () => void
  private ch: Channel
  private session: string
  private directory: string
  private since: number
  constructor(ch: Channel, session: string, directory: string, since: number) {
    this.ch = ch
    this.session = session
    this.directory = directory
    this.since = since
  }
  private database() {
    if (!this.db) {
      this.root = realpathSync(join(this.ch.openCodeData || join(homedir(), '.local/share'), 'opencode'))
      const file = join(this.root, 'opencode.db')
      if (realpathSync(file) !== file) throw Error('unexpected database path')
      this.db = new DatabaseSync(file, { readOnly: true })
      this.db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF')
      this.inbox = !!this.db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_inbox'")
        .get()
    }
    return this.db
  }
  private publish() {
    const tasks = Array.from(this.jobs.values(), (e) => e.task)
    this.ch.background?.(tasks.length, tasks)
  }
  private schedule() {
    if (!this.scheduled)
      this.scheduled = setTimeout(() => {
        this.scheduled = undefined
        this.sync()
      }, 80).unref()
  }
  private listen() {
    if (this.retry) return
    // Recover even if a filesystem coalesces or drops WAL notifications.
    this.retry = setInterval(() => this.schedule(), 2500).unref()
    try {
      this.watcher = watch(this.root, { persistent: false }, (_, file) => {
        if (!file || file === 'opencode.db' || file === 'opencode.db-wal') this.schedule()
      })
      this.watcher.on('error', () => this.watcher?.close())
    } catch {
      /* The fallback also works without directory watches. */
    }
    this.schedule()
  }
  private childTail(child: string) {
    if (!this.db) return
    // Only public assistant text from an actual child; never tool or thought parts.
    const row = this.db
      .prepare(
        `SELECT substr(json_extract(p.data,'$.text'),-8192) AS body,
        length(CAST(json_extract(p.data,'$.text') AS BLOB)) AS bytes
      FROM session_v2 s JOIN session_message m ON m.session_id=s.id
      JOIN session_part p ON p.session_id=s.id AND p.message_id=m.id
      WHERE s.id=? AND s.parent_id=? AND s.directory=? AND m.type='assistant' AND p.type='text'
      AND length(json_extract(p.data,'$.text'))>0
      ORDER BY m.seq DESC,p.ordinal DESC LIMIT 1`,
      )
      .get(child, this.session, this.directory)
    const body = str(row?.body)
    const bytes = Number(row?.bytes ?? 0)
    return { bytes, truncated: bytes > Buffer.byteLength(body), output: taskText(body) }
  }
  private discover(id?: string, call?: string, child = false) {
    const db = this.database()
    const rows = db
      .prepare(
        `SELECT j.id,j.kind,j.child_session_id,j.notification_id,j.time_created,s.project_id
      FROM job j JOIN session_v2 s ON s.id=j.session_id
      WHERE s.id=? AND s.directory=? AND j.time_created>=? AND (? IS NULL OR j.id=?)`,
      )
      .all(this.session, this.directory, this.since, id ?? null, id ?? null)
    let added = false
    for (const row of rows) {
      const key = str(row.id),
        notification = str(row.notification_id),
        kind = str(row.kind)
      if (!key || !notification || this.settled.has(key)) continue
      const childID = kind === 'subagent' ? str(row.child_session_id) : undefined
      if (call && (child ? !childID || childID !== id : kind !== 'shell')) continue
      const existing = this.jobs.get(key)
      if (existing && (!call || existing.task.call)) continue
      const project = str(row.project_id)
      const task: NativeTask = {
        id: existing?.task.id ?? crypto.randomUUID(),
        since: Number(row.time_created),
        background: true,
        call,
        kind: kind === 'shell' ? '命令' : kind === 'subagent' ? '子任务' : '任务',
        state: 'running',
      }
      if (kind === 'shell' && call && /^sh_[\w-]{1,140}$/.test(key))
        task.read = async () =>
          this.jobs.get(key)?.task === task ? shellTail(this.root, project, key) : undefined
      if (childID)
        task.read = async () => (this.jobs.get(key)?.task === task ? this.childTail(childID) : undefined)
      this.jobs.set(key, { task, notification, project, child: childID })
      added = true
    }
    if (added) {
      this.publish()
      this.listen()
    }
  }
  launch(id: string, call: string, child = false) {
    if (!call || !(child ? /^ses_[\w-]{1,140}$/ : /^sh_[\w-]{1,140}$/).test(id)) return false
    try {
      this.discover(id, call, child)
      return this.jobs.get(id)?.task.call === call
    } catch {
      return false
    }
  }
  scan() {
    try {
      this.discover()
    } catch {
      /* Older CLIs may not have a job store. */
    }
  }
  drain(end: () => void) {
    this.scan()
    if (!this.jobs.size && !this.lastResult) return false
    this.end = end
    this.ch.steering?.()
    this.ch.phase?.('background')
    this.schedule()
    return true
  }
  private sync() {
    const db = this.db
    if (!db) return
    try {
      for (const [id, entry] of this.jobs) {
        const row = db
          .prepare(
            // One consistent snapshot. Between exit and the next model turn
            // the job is gone, the *previous* idle is still set and the result
            // exists only in the native session inbox.
            `SELECT s.time_idle,m.seq,m.data,
              EXISTS(SELECT 1 FROM job WHERE session_id=s.id AND id=$id) AS live,
              ${this.inbox ? 'EXISTS(SELECT 1 FROM session_inbox WHERE session_id=s.id AND id=$note)' : '0'} AS queued
            FROM session_v2 s LEFT JOIN session_message m
              ON m.session_id=s.id AND m.id=$note AND m.type='synthetic'
            WHERE s.id=$session AND s.directory=$directory`,
          )
          .get({ $id: id, $note: entry.notification, $session: this.session, $directory: this.directory })
        if (!row?.data) {
          if (row && (row.live || row.queued || !row.time_idle)) continue
          if (entry.task.call) this.ch.step(entry.task.call, { status: 'unknown' })
          this.jobs.delete(id)
          this.settled.add(id)
          this.publish()
          continue
        }
        const data = obj(JSON.parse(str(row.data)))
        const meta = obj(data.metadata)
        if ((meta.jobID && meta.jobID !== id) || (entry.child && meta.childID !== entry.child))
          throw Error('inconsistent job notification')
        this.lastResult = Math.max(this.lastResult, Number(row.seq))
        if (entry.task.call) {
          const output = entry.child
            ? this.childTail(entry.child)?.output
            : (shellTail(this.root, entry.project, id)?.output ?? str(data.text))
          this.ch.step(entry.task.call, {
            status: meta.state === 'completed' && (!meta.exit || meta.exit === 0) ? 'completed' : 'failed',
            output,
            exitCode: meta.exit,
          })
        }
        this.jobs.delete(id)
        this.settled.add(id)
        this.publish()
      }
      if (!this.end || this.jobs.size) return
      const idle = db
        .prepare(`SELECT 1 FROM session_message WHERE session_id=? AND type='idle' AND seq>? LIMIT 1`)
        .get(this.session, this.lastResult)
      if (this.lastResult && !idle) return
      this.discover()
      if (!this.jobs.size) this.end()
    } catch (e) {
      if ((e as { errcode?: number }).errcode === 5) return
      this.ch.done('无法核对 OpenCode 原生任务状态，请在原会话中核实。')
    }
  }
  dispose() {
    clearInterval(this.retry)
    clearTimeout(this.scheduled)
    this.watcher?.close()
    this.db?.close()
    this.db = undefined
    this.jobs.clear()
  }
}
