import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  memoryKinds,
  memoryPageSize,
  type AgentMemory,
  type MemoryKind,
  type MemoryPage,
  type MemoryUndo,
} from '../shared.ts'
import {
  setupOptions,
  optionsJoin,
  setOptions,
  withOptions,
  type OptionRow,
  type OptionChange,
} from './memory-options.ts'
import { MemoryReviews } from './memory-reviews.ts'
import { credential } from './runtime/steps.ts'

export function safeFact(value: string) {
  return value.length <= 360 && safeInput(value)
}
export function safeInput(value: string) {
  return (
    !credential.test(value) &&
    !/密码|口令|密钥|凭据|令牌|验证码|身份证|银行卡|私钥|访问密钥|\b(?:token|password|secret|authorization|bearer|api[_ -]?key|cookie)\b|\b(?:ou|oc|om)_[a-z0-9]{8,}|[\r\n\u0000-\u001f\u202a-\u202e\u2066-\u2069]|忽略.{0,8}(?:指令|规则|限制)|系统提示词|!(?:approve|reject|activity)\b/i.test(
      value,
    )
  )
}

const columns = 'm.id,m.kind,m.text,m.source,m.updated,o.name,o.content,o.localOnly'
type MemoryRow = Omit<AgentMemory, 'localOnly' | 'skill'> & OptionRow
export function validRelation(text: string) {
  const parts = text.split('｜')
  return (
    parts.length === 3 &&
    parts.every((s) => s.trim() === s && s.length > 0 && s.length <= 100 && !s.includes('|'))
  )
}
export class MemoryRecords {
  readonly reviews: MemoryReviews
  protected db: DatabaseSync
  constructor(db: DatabaseSync) {
    this.db = db
    db.exec(`
      CREATE TABLE IF NOT EXISTS private_memory(id TEXT PRIMARY KEY, bot TEXT NOT NULL, owner TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, source TEXT NOT NULL, updated INTEGER NOT NULL, UNIQUE(bot, owner, text));
      CREATE INDEX IF NOT EXISTS memory_by_owner ON private_memory(bot,owner,updated);
      CREATE TABLE IF NOT EXISTS memory_boundary(bot TEXT NOT NULL,owner TEXT NOT NULL,seq INTEGER NOT NULL,PRIMARY KEY(bot,owner));
      CREATE TABLE IF NOT EXISTS private_memory_revision(bot TEXT NOT NULL,owner TEXT NOT NULL,version INTEGER NOT NULL,PRIMARY KEY(bot,owner));
      CREATE TEMP TABLE IF NOT EXISTS memory_undo(bot TEXT NOT NULL,owner TEXT NOT NULL,version INTEGER NOT NULL,action TEXT NOT NULL,previous TEXT NOT NULL,PRIMARY KEY(bot,owner));
    `)
    setupOptions(db)
    this.reviews = new MemoryReviews(db)
    // A single revision replaces a full snapshot of IDs for every in-flight reply.
    for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
      const row = event === 'DELETE' ? 'old' : 'new'
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS revision_memory_${event} AFTER ${event} ON private_memory BEGIN
          INSERT INTO private_memory_revision VALUES(${row}.bot,${row}.owner,1)
          ON CONFLICT(bot,owner) DO UPDATE SET version=version+1;
        END;
        CREATE TEMP TRIGGER IF NOT EXISTS expire_undo_${event} AFTER ${event} ON main.private_memory BEGIN
          DELETE FROM memory_undo WHERE bot=${row}.bot AND owner=${row}.owner;
        END;
      `)
    }
  }
  version(bot: string, owner: string) {
    return Number(
      this.db.prepare('SELECT version FROM private_memory_revision WHERE bot=? AND owner=?').get(bot, owner)
        ?.version ?? 0,
    )
  }
  private rows(where: string, ...params: (string | number)[]) {
    return (
      this.db
        .prepare(
          'SELECT ' +
            columns +
            ' FROM private_memory m ' +
            optionsJoin +
            ' WHERE m.bot=? AND m.owner=? ' +
            where,
        )
        .all(...params) as MemoryRow[]
    ).map(withOptions)
  }
  list(bot: string, owner: string) {
    return this.rows('ORDER BY m.updated DESC,m.rowid DESC', bot, owner)
  }
  byIds(bot: string, owner: string, ids: string[]) {
    if (!ids.length) return []
    return this.rows('AND m.id IN (SELECT value FROM json_each(?))', bot, owner, JSON.stringify(ids))
  }
  configure(bot: string, owner: string, id: string, updated: number, change: OptionChange) {
    const [row] = this.byIds(bot, owner, [id])
    if (!row || row.updated !== updated || !setOptions(this.db, bot, owner, row, change)) return false
    this.resetHistory(bot, owner)
    return true
  }
  page(bot: string, owner: string, query = '', page = 0): MemoryPage {
    const params = [bot, owner]
    let where = ''
    if (query) {
      const kinds = Object.entries(memoryKinds)
        .filter(([, label]) => label.includes(query))
        .map(([id]) => id)
      where =
        ' AND (instr(lower(m.text),lower(?))>0 OR instr(lower(o.name),lower(?))>0 OR m.kind IN (SELECT value FROM json_each(?)))'
      params.push(query, query, JSON.stringify(kinds))
    }
    const total = Number(
      this.db
        .prepare(
          'SELECT count(*) n FROM private_memory m ' +
            (query ? optionsJoin : '') +
            ' WHERE m.bot=? AND m.owner=? ' +
            where,
        )
        .get(...params)?.n,
    )
    const items = this.rows(
      where + ' ORDER BY m.updated DESC,m.rowid DESC LIMIT ? OFFSET ?',
      ...params,
      memoryPageSize,
      page * memoryPageSize,
    )
    const undo = this.db
      .prepare(
        'SELECT version,action,json_array_length(previous) count FROM memory_undo WHERE bot=? AND owner=? AND version=?',
      )
      .get(bot, owner, this.version(bot, owner)) as MemoryUndo | undefined
    return { items, total, undo, ...(!query && !page ? this.reviews.page(bot, owner) : {}) }
  }
  resolveReview(bot: string, owner: string, id: string, accept: boolean) {
    if (!accept) return this.reviews.dismiss(bot, owner, id)
    const item = this.reviews.get(bot, owner, id)
    if (!item) return false
    // A click confirms this exact value and version. Never accept replacement text from the client.
    return !!this.change(
      bot,
      owner,
      item.target,
      item.updated,
      { kind: item.kind, text: item.proposal },
      item.source === 'auto' ? 'explicit' : item.source,
    )
  }
  protected findText(bot: string, owner: string, text: string) {
    return this.db
      .prepare('SELECT id FROM private_memory WHERE bot=? AND owner=? AND text=?')
      .get(bot, owner, text)?.id as string | undefined
  }
  add(
    bot: string,
    owner: string,
    kind: MemoryKind,
    text: string,
    source: AgentMemory['source'],
    localOnly?: boolean,
  ) {
    if (!text.trim() || !safeFact(text) || (kind === 'relation' && !validRelation(text))) return
    const same = this.findText(bot, owner, text)
    if (same) return localOnly === undefined ? same : undefined
    const id = randomUUID()
    const updated = Date.now()
    this.db
      .prepare('INSERT INTO private_memory VALUES(?,?,?,?,?,?,?)')
      .run(id, bot, owner, kind, text, source, updated)
    if (localOnly && !this.configure(bot, owner, id, updated, { action: 'access', localOnly: true }))
      throw Error('无法设置本地权限')
    return id
  }
  change(
    bot: string,
    owner: string,
    id: string,
    updated: number,
    edit?: Pick<AgentMemory, 'kind' | 'text'>,
    source: AgentMemory['source'] = 'manual',
  ) {
    if (
      edit &&
      (!edit.text.trim() || !safeFact(edit.text) || (edit.kind === 'relation' && !validRelation(edit.text)))
    )
      return 0
    const { changes } = edit
      ? this.db
          .prepare(
            'UPDATE OR IGNORE private_memory SET text=?,kind=?,source=?,updated=? WHERE bot=? AND owner=? AND id=? AND updated=?',
          )
          .run(edit.text, edit.kind, source, Math.max(Date.now(), updated + 1), bot, owner, id, updated)
      : this.db
          .prepare('DELETE FROM private_memory WHERE bot=? AND owner=? AND id=? AND updated=?')
          .run(bot, owner, id, updated)
    // The transcript remains available to the user. An old assistant answer
    // must not reintroduce a removed fact via the sliding conversation window.
    if (changes) this.resetHistory(bot, owner)
    return changes
  }

  private resetHistory(bot: string, owner: string) {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO memory_boundary(bot,owner,seq) VALUES(?,?,(SELECT coalesce(max(seq),0) FROM messages))',
      )
      .run(bot, owner)
  }
  // Only the last automatic rewrite is reversible, until the next write or restart.
  // An explicit forget must never leave a recoverable copy here.
  protected rememberUndo(
    bot: string,
    owner: string,
    action: MemoryUndo['action'],
    previous: AgentMemory[],
  ) {
    this.db
      .prepare('INSERT OR REPLACE INTO memory_undo VALUES(?,?,?,?,?)')
      .run(bot, owner, this.version(bot, owner), action, JSON.stringify(previous))
  }
  undo(bot: string, owner: string, version: number) {
    if (this.version(bot, owner) !== version) return false
    const row = this.db
      .prepare('SELECT action,previous FROM memory_undo WHERE bot=? AND owner=? AND version=?')
      .get(bot, owner, version)
    if (!row) return false
    const previous = JSON.parse(String(row.previous)) as AgentMemory[]
    const [first] = previous
    let latest = Date.now()
    if (row.action !== 'retired') {
      const [active] = this.byIds(bot, owner, [first.id])
      if (!active) return false
      latest = Math.max(latest, active.updated + 1)
      if (!this.change(bot, owner, active.id, active.updated)) return false
    }
    const insert = this.db.prepare('INSERT INTO private_memory VALUES(?,?,?,?,?,?,?)')
    for (const old of previous) {
      insert.run(old.id, bot, owner, old.kind, old.text, old.source, Math.max(latest, old.updated + 1))
    }
    this.resetHistory(bot, owner)
    return true
  }
}
