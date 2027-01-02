import {
  nativeDefaults,
  minimumIdleMinutes,
  timeoutDefaults,
  validTimeouts,
  type TimeoutSettings,
} from '../timeouts.ts'
import { providerStorage } from './provider-storage.ts'
import type { Work } from './work.ts'
import { Ledger } from './ledger.ts'
import type { Pending } from './feishu-outbox.ts'
import { ImageStore } from './images.ts'
import { PrivateMemory } from './agent-memory.ts'
import { GroupNotebook } from './group-memory.ts'
import { platformAdmin } from './platform-access.ts'
import { isPlatform } from '../shared.ts'
import { DatabaseSync } from 'node:sqlite'
import { randomBytes, createHash } from 'node:crypto'
import type {
  Member,
  Bot,
  Session,
  Message,
  DeliveryState,
  PlatformRecord,
  GroupRequest,
  RepositoryAccess,
  ReviewDraft,
  Platform,
  Channel,
  SessionSettings,
  RunInfo,
} from '../shared.ts'

export const key = () => randomBytes(6).toString('hex')
export const secret = () => randomBytes(32).toString('base64url')
export const hash = (s: string) => createHash('sha256').update(s).digest('hex')

export type Account = Member & {
  timeouts?: TimeoutSettings
  digest: string
  taskInbox?: {
    since: number
    read: Record<string, number>
    followMinutes?: number
    follow?: Record<string, number>
    push?: {
      mode: 'attention' | 'all'
      binding: string
      activation: string
      since: number
      sent: Record<string, number>
      last?: { at: number; state: string }
    }
  }
}
// Internal checkpoint for tool-free owner messages. Never expose platform IDs in snapshots.
export type PrivateTurn = {
  quoted?: true
  scope: string
  sourceId: string
  question?: string
  started: number
  restarts: number
  uuid: string
  cardId?: string
  stream?: import('./feishu-stream.ts').StreamCard
  reactionId?: string
}
export type Conversation = Session & {
  teamUses?: { id: string; release: string }[]
  teamScope?: string
  teamSources?: string[]
  teamFrom?: number
  teamFloor?: number
  teamEpoch?: string
  scheduleId?: string
  groupOrigin?: true
  privateTurn?: PrivateTurn
  replyTo?: Channel
  replyOrigin?: { scope?: string; sender?: string; policy: string; groupOrigin?: string }
  holdReply?: boolean
  resume?: string
  job?: string
  lease?: number
  pendingBotModel?: string
  platformJob?: { platform: Platform; sender: string; chat: string }
  pending?: SessionSettings
}
export function profile({ digest: _, taskInbox: _inbox, timeouts: _timeouts, ...rest }: Account): Member {
  return { ...rest, ids: rest.ids.feishu ? { feishu: rest.ids.feishu } : {} }
}
export function runInfo(settings?: SessionSettings): RunInfo | undefined {
  if (!settings) return
  const { model, effort, mode } = settings
  return { model, effort, mode }
}
export function summary({
  teamUses: _assets,
  teamScope: _scope,
  teamSources: _sources,
  teamFrom: _from,
  teamFloor: _floor,
  teamEpoch: _epoch,
  resume: _,
  job: __,
  lease: ___,
  holdReply: _hold,
  replyTo: _destination,
  replyOrigin: _origin,
  privateTurn: _turn,
  scheduleId: _schedule,
  groupOrigin,
  pendingBotModel: _botModel,
  platformJob: _platformJob,
  pending,
  ...rest
}: Conversation): Session {
  return {
    ...rest,
    ...(groupOrigin ? { groupRoom: true } : {}),
    links: rest.links.filter((l) => isPlatform(l.platform)),
    activeRun: runInfo(pending),
  }
}

export class Records<T extends { id: string }> {
  private readonly mapProvider: ReturnType<typeof providerStorage>
  db: DatabaseSync
  name: string
  constructor(db: DatabaseSync, name: string) {
    this.db = db
    this.name = name
    this.mapProvider = providerStorage(name)
    db.exec('CREATE TABLE IF NOT EXISTS ' + name + '(id TEXT PRIMARY KEY, json TEXT NOT NULL)')
  }
  private decode(json: unknown): T {
    const row = JSON.parse(String(json))
    return this.mapProvider ? (this.mapProvider(row, false) as T) : row
  }
  all(): T[] {
    return this.db
      .prepare('SELECT json FROM ' + this.name)
      .all()
      .map((r) => this.decode(r.json))
  }
  get(id: string): T | undefined {
    const row = this.db.prepare('SELECT json FROM ' + this.name + ' WHERE id=?').get(id)
    return row ? this.decode(row.json) : undefined
  }
  delete(id: string) {
    this.db.prepare('DELETE FROM ' + this.name + ' WHERE id=?').run(id)
  }
  put(record: T) {
    this.db
      .prepare('INSERT OR REPLACE INTO ' + this.name + ' VALUES(?,?)')
      .run(record.id, JSON.stringify(this.mapProvider ? this.mapProvider(record, true) : record))
    return record
  }
}

class Sessions extends Records<Conversation> {
  constructor(db: DatabaseSync) {
    super(db, 'sessions')
    db.exec(`
      UPDATE sessions SET json=json_set(json,'$.groupOrigin',json('true'))
        WHERE json_extract(json,'$.links[0].group')=1 AND json_extract(json,'$.groupOrigin') IS NOT 1;
      CREATE INDEX IF NOT EXISTS workspace_owner ON sessions(json_extract(json,'$.owner'))
        WHERE json_extract(json,'$.inbox') IS NULL;
      CREATE INDEX IF NOT EXISTS platform_recent ON sessions(json_extract(json,'$.owner'),json_extract(json,'$.updated') DESC,id DESC)
        WHERE json_extract(json,'$.inbox') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS group_chat ON sessions(json_extract(json,'$.bot'),json_extract(json,'$.links[0].chat'),json_extract(json,'$.updated') DESC)
        WHERE json_extract(json,'$.links[0].group')=1;
      CREATE INDEX IF NOT EXISTS active_jobs ON sessions(json_extract(json,'$.status'))
        WHERE json_extract(json,'$.job') IS NOT NULL;
    `)
  }
  private rows(where: string, ...args: (string | number)[]): Conversation[] {
    return this.db
      .prepare('SELECT json FROM sessions WHERE ' + where)
      .all(...args)
      .map((r) => JSON.parse(String(r.json)))
  }
  workspace(owner: string) {
    return this.rows("json_extract(json,'$.owner')=? AND json_extract(json,'$.inbox') IS NULL", owner)
  }
  jobs() {
    return this.rows("json_extract(json,'$.job') IS NOT NULL")
  }
  privateChats(owner: string) {
    return this.rows(
      `json_extract(json,'$.owner')=? AND NOT coalesce(json_extract(json,'$.archived'),0)
      AND json_extract(json,'$.links[0].group') IS NOT 1 AND json_extract(json,'$.groupOrigin') IS NOT 1 AND json_extract(json,'$.groupRoom') IS NOT 1`,
      owner,
    )
  }
  group(
    bot: string,
    platform: Platform,
    chat: string,
    owner?: string,
    thread?: string,
    room = false,
  ): Conversation | undefined {
    const predicate = `json_extract(json,'$.links[0].group')=1 AND json_extract(json,'$.bot')=?
       AND json_extract(json,'$.links[0].chat')=? AND json_extract(json,'$.links[0].platform')=?
       AND NOT coalesce(json_extract(json,'$.archived'),0)`
    const args = [bot, chat, platform]
    let scope = ''
    if (owner) {
      args.push(owner)
      scope = " AND json_extract(json,'$.owner')=?"
      if (room) scope += " AND json_extract(json,'$.groupRoom')=1"
      else {
        scope +=
          " AND json_extract(json,'$.groupRoom') IS NOT 1 AND coalesce(json_extract(json,'$.links[0].thread'),'')=?"
        args.push(thread ?? '')
      }
    }
    return this.rows(
      predicate + scope + " ORDER BY json_extract(json,'$.updated') DESC LIMIT 1",
      ...args,
    )[0]
  }
  platformPage(owner: string, bots: string[], page: number, platform: Platform = 'feishu') {
    const limit = 12
    const rows = this.rows(
      `json_extract(json,'$.owner')=? AND json_extract(json,'$.inbox') IS NOT NULL
      AND json_extract(json,'$.bot') IN (SELECT value FROM json_each(?))
      AND json_extract(json,'$.inbox')=?
      ORDER BY json_extract(json,'$.updated') DESC,id DESC LIMIT ? OFFSET ?`,
      owner,
      JSON.stringify(bots),
      platform,
      limit + 1,
      page * limit,
    )
    const records: PlatformRecord[] = rows
      .slice(0, limit)
      .map(({ id, title, bot, updated, status, inbox, archived, groupRoom, groupOrigin, links }) => ({
        id,
        title,
        bot,
        updated,
        status,
        inbox,
        archived,
        group: !!groupRoom || !!groupOrigin || !!links[0]?.group,
      }))
    return { records, more: rows.length > limit }
  }
}

export class Store {
  get timeouts(): TimeoutSettings {
    // Old snapshots also stored a fixed short-request deadline. Preserve all other settings.
    const { requestSeconds: _retired, ...settings } = (this.accounts.get('admin')?.timeouts ??
      {}) as Partial<TimeoutSettings> & { requestSeconds?: number }
    for (const key of ['codingIdleMinutes', 'teamIdleMinutes', 'workerMaxMinutes'] as const) {
      const n = settings[key]
      if (n !== undefined && Number.isInteger(n) && n > 0 && n < minimumIdleMinutes)
        settings[key] = minimumIdleMinutes
    }
    const upgraded = { ...nativeDefaults, ...settings }
    return validTimeouts(upgraded) ? upgraded : { ...timeoutDefaults }
  }
  readonly taskListeners = new Set<() => void>()
  private pendingTasks = false
  // Wait for the transaction and the runtime to finish updating the same turn.
  signalTasks = () => {
    if (this.pendingTasks || !this.taskListeners.size) return
    this.pendingTasks = true
    setImmediate(() => {
      this.pendingTasks = false
      for (const send of this.taskListeners) send()
    })
  }
  work: Records<Work>
  ledger: Ledger
  db: DatabaseSync
  accounts: Records<Account>
  bots: Records<Bot>
  sessions: Sessions
  groupRequests: Records<GroupRequest>
  repositoryAccess: Records<RepositoryAccess>
  reviewDrafts: Records<ReviewDraft>
  outbox: Records<Pending>
  images: ImageStore
  notebook: GroupNotebook
  memory: PrivateMemory
  constructor(file: string, adminKey: string) {
    this.db = new DatabaseSync(file)
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS assistant_audit_key(id INTEGER PRIMARY KEY, salt TEXT NOT NULL);
      INSERT OR IGNORE INTO assistant_audit_key VALUES(1, hex(randomblob(32)));
      CREATE TABLE IF NOT EXISTS assistant_audit(seq INTEGER PRIMARY KEY AUTOINCREMENT,time INTEGER NOT NULL,
        scope TEXT NOT NULL,actor TEXT NOT NULL,tool TEXT NOT NULL,resource TEXT NOT NULL,decision TEXT NOT NULL);
      CREATE TRIGGER IF NOT EXISTS assistant_audit_limit AFTER INSERT ON assistant_audit
        BEGIN DELETE FROM assistant_audit WHERE seq <= NEW.seq - 10000; END;
      CREATE TABLE IF NOT EXISTS messages(seq INTEGER PRIMARY KEY, session TEXT NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS history ON messages(session,seq);
      CREATE INDEX IF NOT EXISTS pending_platform_deliveries ON messages(session)
        WHERE json_extract(json,'$.delivery.state')='sending';
      CREATE TABLE IF NOT EXISTS received(id TEXT PRIMARY KEY, time INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS preview_shares(
        id TEXT PRIMARY KEY, digest TEXT NOT NULL UNIQUE, session TEXT NOT NULL, path TEXT NOT NULL,
        created INTEGER NOT NULL, expires INTEGER NOT NULL, bytes INTEGER NOT NULL, content TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tickets(token TEXT PRIMARY KEY, uid TEXT NOT NULL, expires INTEGER NOT NULL);`)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS team_retired(seq INTEGER PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS team_assets(id TEXT PRIMARY KEY,bot TEXT NOT NULL,json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS team_bot ON team_assets(bot);
      CREATE TABLE IF NOT EXISTS team_group_defaults(bot TEXT NOT NULL, kind TEXT NOT NULL, enabled INTEGER NOT NULL, exceptions TEXT NOT NULL,
        revision TEXT NOT NULL, PRIMARY KEY(bot,kind));
      CREATE TABLE IF NOT EXISTS team_group_exclusions(asset TEXT NOT NULL, chat TEXT NOT NULL, PRIMARY KEY(asset,chat));
      CREATE TABLE IF NOT EXISTS group_skill_grants(bot TEXT NOT NULL, name TEXT NOT NULL, digest TEXT NOT NULL,
        exceptions TEXT NOT NULL, revision TEXT NOT NULL, PRIMARY KEY(bot,name));
      CREATE TABLE IF NOT EXISTS group_skill_epochs(bot TEXT NOT NULL, scope TEXT NOT NULL, epoch TEXT NOT NULL,
        PRIMARY KEY(bot,scope));
      CREATE TABLE IF NOT EXISTS group_targets(bot TEXT NOT NULL, chat TEXT NOT NULL, scope TEXT NOT NULL, pin TEXT NOT NULL, origin TEXT NOT NULL, reply TEXT, created INTEGER NOT NULL, target TEXT, PRIMARY KEY(bot,chat,scope));
      CREATE TABLE IF NOT EXISTS team_live(bot TEXT NOT NULL, scope TEXT NOT NULL, asset TEXT NOT NULL, version INTEGER NOT NULL,
        pin TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, skill TEXT NOT NULL,PRIMARY KEY(bot,scope,asset));
      CREATE VIRTUAL TABLE IF NOT EXISTS team_parts USING fts5(terms,asset UNINDEXED,line UNINDEXED,body UNINDEXED);
      CREATE TABLE IF NOT EXISTS team_events(seq INTEGER PRIMARY KEY, bot TEXT NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS team_log ON team_events(bot,seq);`)
    this.ledger = new Ledger(this.db)
    this.ledger.onChange = this.signalTasks
    this.work = new Records(this.db, 'work_links')
    this.accounts = new Records(this.db, 'accounts')
    this.sessions = new Sessions(this.db)
    this.groupRequests = new Records(this.db, 'group_requests')
    this.repositoryAccess = new Records(this.db, 'repository_access')
    this.reviewDrafts = new Records(this.db, 'runtime_review_drafts')
    this.outbox = new Records(this.db, 'feishu_outbox')
    this.images = new ImageStore(this.db)
    this.notebook = new GroupNotebook(this.db)
    this.memory = new PrivateMemory(this.db)
    this.bots = new Records(this.db, 'bots')
    // Upgrade only the old time fields. Keep all history, scope and permission settings intact.
    for (const bot of this.bots.all()) {
      const limits = bot.assistantLimits
      if (!limits) continue
      if (
        limits.bashSeconds >= minimumIdleMinutes * 60 &&
        (limits.idleMinutes ?? minimumIdleMinutes) >= minimumIdleMinutes
      )
        continue
      limits.bashSeconds = Math.max(minimumIdleMinutes * 60, limits.bashSeconds)
      if (limits.idleMinutes !== undefined)
        limits.idleMinutes = Math.max(minimumIdleMinutes, limits.idleMinutes)
      this.bots.put(bot)
    }
    const admin = this.accounts.get('admin') ?? {
      id: 'admin',
      role: 'admin',
      enabled: true,
      name: '管理员',
      ids: {},
      digest: '',
    }
    if (admin.digest !== hash(adminKey)) this.logoutAll('admin')
    this.accounts.put({ ...admin, digest: hash(adminKey) })
    for (const s of this.sessions.all()) {
      if (s.status !== 'running' && !(s.scheduleId && s.job)) continue
      if (s.privateTurn && s.job && s.bot && s.inbox === 'feishu' && !s.agent && !s.groupRoom) {
        // Only the inbox can restart this turn, after the live route has been verified.
        this.sessions.put({ ...s, status: 'waiting', lease: undefined })
      } else this.interrupt(s)
    }
    // Only messages with a durable, deduplicated job can resume safely.
    this.db.exec(`UPDATE messages SET json=json_set(json,'$.delivery.state','unknown')
      WHERE json_extract(json,'$.delivery.state') IN ('sending','retrying') AND NOT EXISTS (
        SELECT 1 FROM feishu_outbox WHERE id=json_extract(messages.json,'$.id')
        AND json_extract(feishu_outbox.json,'$.session')=messages.session
      )`)
    this.cleanup()
  }
  interrupt(s: Conversation) {
    this.transaction(() => {
      this.add(s.id, {
        role: 'error',
        body: s.privateTurn
          ? '服务重启后无法安全恢复本次私聊，请重新发送。'
          : '服务重启，任务已中断。请检查工作目录后重试。',
      })
      this.sessions.put({
        ...s,
        status: 'failed',
        job: undefined,
        lease: undefined,
        pending: undefined,
        platformJob: undefined,
        replyTo: undefined,
        replyOrigin: undefined,
        privateTurn: undefined,
        scheduleId: undefined,
      })
    })
  }
  transaction<T>(fn: () => T) {
    if (this.db.isTransaction) return fn()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
  ticket(user: string) {
    const token = secret()
    this.db.prepare('INSERT INTO tickets VALUES(?,?,?)').run(hash(token), user, Date.now() + 7 * 86400000)
    return token
  }
  user(token: string) {
    return this.ticketOwner(hash(token))
  }
  ticketOwner(digest: string) {
    const row = this.db
      .prepare('SELECT uid FROM tickets WHERE token=? AND expires>?')
      .get(digest, Date.now())
    return row ? this.accounts.get(String(row.uid)) : undefined
  }
  logoutAll(id: string) {
    this.db.prepare('DELETE FROM tickets WHERE uid=?').run(id)
  }
  logout(token: string) {
    this.db.prepare('DELETE FROM tickets WHERE token=?').run(hash(token))
  }
  currentApplicant(row: GroupRequest) {
    return !!row.applicant && platformAdmin(this.accounts.get(row.applicant), 'feishu', row.sender)
  }
  pendingRequests() {
    const since = Date.now() - 7 * 86400000
    return this.groupRequests.all().filter((row) => row.created > since && this.currentApplicant(row))
  }
  groupPending(bot: string) {
    return this.pendingRequests().filter((row) => row.bot === bot).length
  }
  cleanup() {
    for (const name of ['feishu_inbox', 'runtime_topic_inbox']) {
      if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
        this.db
          .prepare(
            'DELETE FROM ' +
              name +
              " WHERE json_extract(json,'$.review') IS NOT NULL AND json_extract(json,'$.time')<?",
          )
          .run(Date.now() - 86400000)
    }
    this.images.cleanup()
    this.db.prepare('DELETE FROM preview_shares WHERE expires<=?').run(Date.now())
    this.db.prepare('DELETE FROM tickets WHERE expires<=?').run(Date.now())
    this.db
      .prepare("DELETE FROM group_requests WHERE json_extract(json,'$.created')<?")
      .run(Date.now() - 7 * 86400000)
    this.db.prepare('DELETE FROM received WHERE time<?').run(Date.now() - 7 * 86400000)
  }
  seen(id: string) {
    return !this.db.prepare('INSERT OR IGNORE INTO received VALUES(?,?)').run(id, Date.now()).changes
  }
  // Dispatch and privacy decisions bypass memoryAnswer. Clear only the
  // unprocessed marker for this question when committing its receipt.
  skipPendingMemory(session: string, question: string) {
    this.db
      .prepare(
        `UPDATE messages SET json=json_remove(json,'$.memory')
      WHERE session=? AND json_extract(json,'$.id')=? AND json_extract(json,'$.role')='user'
        AND json_extract(json,'$.memory.state')='pending'`,
      )
      .run(session, question)
  }
  add(id: string, message: Pick<Message, 'body' | 'role'> & Partial<Message>) {
    // Only a terminal failure ends a pending decision. Recoverable private turns
    // do not append an error, and an already committed decision stays intact.
    if (message.role === 'error') {
      this.db
        .prepare(
          `UPDATE messages SET json=json_set(json,'$.memory.state','unavailable')
        WHERE seq=(SELECT max(seq) FROM messages WHERE session=?)
          AND json_extract(json,'$.role')='user' AND json_extract(json,'$.memory.state')='pending'`,
        )
        .run(id)
    }
    const row: Message = { id: key(), time: Date.now(), source: 'web', ...message }
    this.db.prepare('INSERT INTO messages(session,json) VALUES(?,?)').run(id, JSON.stringify(row))
    return row
  }
  delivery(session: string, message: string, state: DeliveryState) {
    this.db
      .prepare(
        `UPDATE messages SET json=json_set(json,'$.delivery.state',?)
      WHERE session=? AND json_extract(json,'$.id')=? AND json_extract(json,'$.delivery.state') IN ('sending','retrying')`,
      )
      .run(state, session, message)
  }
  history(session: string, limit = 100, after = 0): Message[] {
    return this.db
      .prepare(
        'SELECT json FROM messages WHERE session=? AND seq>? AND seq NOT IN (SELECT seq FROM team_retired) ORDER BY seq DESC LIMIT ?',
      )
      .all(session, after, limit)
      .reverse()
      .map((r) => JSON.parse(String(r.json)))
  }
}
