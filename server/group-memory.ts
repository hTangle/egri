import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { GroupMemory, Source } from '../shared.ts'
import { credential } from './runtime/steps.ts'

export type TopicNote = Pick<GroupMemory, 'title' | 'summary' | 'decisions' | 'tasks'>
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
  save(bot: string, e: Source, notes: TopicNote[]) {
    const topic = scope(e)
    const now = Date.now()
    for (const note of notes.slice(0, 3)) {
      if (!safe(note)) continue
      const id = digest(
        JSON.stringify([bot, e.chat, topic, note.title.normalize('NFKC').toLowerCase().trim()]),
      )
      this.db
        .prepare(
          'INSERT OR REPLACE INTO group_memory(id,bot,chat,scope,origin,updated,note) VALUES(?,?,?,?,?,?,?)',
        )
        .run(id, bot, e.chat, topic, topic ? null : digest(e.id), now, JSON.stringify(note))
    }
    this.db
      .prepare(
        'DELETE FROM group_memory WHERE id IN (SELECT id FROM group_memory WHERE bot=? AND chat=? ORDER BY updated DESC,rowid DESC LIMIT -1 OFFSET 24)',
      )
      .run(bot, e.chat)
  }
  recall(bot: string, e: Source) {
    const topic = scope(e)
    // Feishu can create the thread only after our first reply. Include its
    // originating question, never the other discussions from the main chat.
    const root = e.root || e.parent
    const rows = this.db
      .prepare(
        'SELECT note,updated FROM group_memory WHERE bot=? AND chat=? AND (scope=? OR origin=?) AND updated>? ORDER BY (scope=?) DESC,updated DESC,rowid DESC LIMIT 24',
      )
      .all(bot, e.chat, topic, root ? digest(root) : null, Date.now() - retention, topic)
    // All scoped candidates fit the per-chat bound. Let the discussion model
    // match paraphrases instead of dropping topics without a lexical overlap.
    const seen = new Set<string>()
    return rows.flatMap((row) => {
      const note = JSON.parse(String(row.note)) as TopicNote
      const title = note.title.normalize('NFKC').toLowerCase()
      if (seen.has(title)) return []
      seen.add(title)
      return [{ ...note, updated: new Date(Number(row.updated)).toISOString(), n: seen.size }]
    })
  }
  list(bot: string): GroupMemory[] {
    return this.db
      .prepare(
        'SELECT id,chat,scope,updated,note FROM group_memory WHERE bot=? AND updated>? ORDER BY updated DESC,rowid DESC LIMIT 200',
      )
      .all(bot, Date.now() - retention)
      .map((row) => ({
        ...JSON.parse(String(row.note)),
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
