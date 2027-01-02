import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { GroupMemory, Source } from '../shared.ts'
import { credential } from './runtime/steps.ts'

export type TopicNote = Pick<GroupMemory, 'title' | 'summary' | 'decisions' | 'tasks'>
export type RepositoryPin = { name: string; stamp: string }
type StoredNote = TopicNote & { repositories?: RepositoryPin[]; replies?: string[] }
function visible({ title, summary, decisions, tasks }: StoredNote): TopicNote {
  return { title, summary, decisions, tasks }
}
const retention = 30 * 86400000
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
function scope(e: Source) {
  // Never fall back from a Feishu thread, root or quote to an entire chat.
  return e.threadId ? 'thread:' + e.threadId : e.root || e.parent ? 'root:' + (e.root || e.parent) : ''
}

export function safe(note: TopicNote) {
  const content = [note.title, note.summary, ...note.decisions, ...note.tasks].join('\n')
  return (
    !credential.test(content) &&
    !/密码|密钥|令牌|验证码|(?:^|\s)!(?:write|approve|reject)|\b(?:ou|oc|om)_[a-z0-9]{8,}/i.test(content)
  )
}

export class GroupNotebook {
  private db: DatabaseSync
  constructor(db: DatabaseSync) {
    this.db = db
    db.exec(`CREATE TABLE IF NOT EXISTS group_memory(
      id TEXT PRIMARY KEY, bot TEXT NOT NULL, chat TEXT NOT NULL,
      scope TEXT NOT NULL, origin TEXT, updated INTEGER NOT NULL, note TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS memory_chat ON group_memory(bot,chat,updated DESC);
    CREATE INDEX IF NOT EXISTS memory_age ON group_memory(updated);`)
  }
  save(bot: string, e: Source, notes: TopicNote[], repositories?: RepositoryPin[]) {
    const topic = scope(e)
    const now = Date.now()
    for (const note of notes.slice(0, 3)) {
      if (!safe(note)) continue
      const id = digest(
        JSON.stringify([
          bot,
          e.chat,
          topic,
          note.title.normalize('NFKC').toLowerCase().trim(),
          ...(repositories ? [repositories, note.summary] : []),
        ]),
      )
      const stored: StoredNote = { ...visible(note), repositories }
      // Refreshing the same investigation must not orphan a thread started
      // from its first question or a quote of an earlier answer.
      const old = this.db
        .prepare('SELECT origin,note FROM group_memory WHERE id=? AND updated>?')
        .get(id, now - retention)
      if (old?.origin) {
        const previous = JSON.parse(String(old.note)) as StoredNote
        stored.replies = [...new Set([...(previous.replies ?? []), String(old.origin)])].slice(-16)
      }
      this.db
        .prepare(
          'INSERT OR REPLACE INTO group_memory(id,bot,chat,scope,origin,updated,note) VALUES(?,?,?,?,?,?,?)',
        )
        .run(id, bot, e.chat, topic, digest(e.id), now, JSON.stringify(stored))
    }
    this.db
      .prepare(
        'DELETE FROM group_memory WHERE id IN (SELECT id FROM group_memory WHERE bot=? AND chat=? ORDER BY updated DESC,rowid DESC LIMIT -1 OFFSET 24)',
      )
      .run(bot, e.chat)
  }
  // A quote can refer to our reply instead of the question. Store only hashes,
  // on the managed note itself, so deletion also forgets the reply relationship.
  link(bot: string, chat: string, origin: string, reply: string) {
    try {
      const id = digest(reply)
      for (const row of this.db
        .prepare('SELECT id,note FROM group_memory WHERE bot=? AND chat=? AND origin=?')
        .all(bot, chat, origin)) {
        const note = JSON.parse(String(row.note)) as StoredNote
        note.replies = [...new Set([...(note.replies ?? []), id])].slice(-16)
        this.db
          .prepare('UPDATE group_memory SET note=? WHERE id=? AND origin=?')
          .run(JSON.stringify(note), String(row.id), origin)
      }
    } catch {
      // A confirmed send must never be retried when an optional link fails.
      console.warn('群摘要关联失败')
    }
  }
  recall(bot: string, e: Source, permitted?: (pins: RepositoryPin[]) => boolean) {
    const topic = scope(e)
    // Feishu can create the thread only after our first reply. Include its
    // originating question, never the other discussions from the main chat.
    const anchor = e.root || e.parent
    const rows = this.db
      .prepare(
        "SELECT scope,origin,note,updated FROM group_memory WHERE bot=? AND chat=? AND (scope=? OR scope='') AND updated>? ORDER BY (scope=?) DESC,updated DESC,rowid DESC LIMIT 24",
      )
      .all(bot, e.chat, topic, Date.now() - retention, topic)
    // All scoped candidates fit the per-chat bound. Let the discussion model
    // match paraphrases instead of dropping topics without a lexical overlap.
    const seen = new Set<string>()
    return rows.flatMap((row) => {
      if (row.scope !== topic && !anchor) return []
      const note = JSON.parse(String(row.note)) as StoredNote
      const id = row.scope === topic ? e.parent || anchor : anchor
      const linked = id && (row.origin === digest(id) || note.replies?.includes(digest(id)))
      if (row.scope !== topic && !linked) return []
      if (note.repositories && !permitted?.(note.repositories)) return []
      const title = note.repositories
        ? JSON.stringify([note.title, note.summary])
        : note.title.normalize('NFKC').toLowerCase()
      if (seen.has(title)) return []
      seen.add(title)
      return [
        {
          ...visible(note),
          ...(note.repositories ? { sourceHint: true } : {}),
          ...(linked && note.repositories ? { linked: true } : {}),
          updated: new Date(Number(row.updated)).toISOString(),
          n: seen.size,
        },
      ]
    })
  }
  list(bot: string): GroupMemory[] {
    return this.db
      .prepare(
        'SELECT id,chat,scope,updated,note FROM group_memory WHERE bot=? AND updated>? ORDER BY updated DESC,rowid DESC LIMIT 200',
      )
      .all(bot, Date.now() - retention)
      .map((row) => ({
        ...visible(JSON.parse(String(row.note))),
        id: String(row.id),
        chat: String(row.chat),
        updated: Number(row.updated),
        threaded: !!row.scope,
      }))
  }
  edit(bot: string, id: string, updated: number, changes: Omit<TopicNote, 'title'>) {
    const row = this.db
      .prepare('SELECT chat,note FROM group_memory WHERE bot=? AND id=? AND updated=? AND updated>?')
      .get(bot, id, updated, Date.now() - retention)
    if (!row) return
    const note = { ...JSON.parse(String(row.note)), ...changes }
    if (!safe(note)) return
    return this.db
      .prepare('UPDATE group_memory SET note=?,updated=? WHERE bot=? AND id=? AND updated=? RETURNING chat')
      .get(JSON.stringify(note), Math.max(Date.now(), updated + 1), bot, id, updated)?.chat
  }
  delete(bot: string, id: string) {
    return this.db.prepare('DELETE FROM group_memory WHERE bot=? AND id=? RETURNING chat').get(bot, id)
      ?.chat
  }
  prune(bot: string, keep: (chat: string) => boolean) {
    for (const { chat } of this.db.prepare('SELECT DISTINCT chat FROM group_memory WHERE bot=?').all(bot))
      if (!keep(String(chat)))
        this.db.prepare('DELETE FROM group_memory WHERE bot=? AND chat=?').run(bot, chat)
  }
  cleanup() {
    this.db.prepare('DELETE FROM group_memory WHERE updated<=?').run(Date.now() - retention)
  }
}
