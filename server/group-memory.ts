import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { GroupMemory, Source } from '../shared.ts'
import type { AssistantRetrieval } from './assistant-retrieval.ts'
import { findTopics, topicSchema, type TopicHit } from './topic-index.ts'
import { credential } from './runtime/steps.ts'

export type TopicNote = Pick<GroupMemory, 'title' | 'summary' | 'decisions' | 'tasks'>
export type RepositoryPin = { name: string; stamp: string }
export type StoredNote = TopicNote & { repositories?: RepositoryPin[]; replies?: string[] }
function visible({ title, summary, decisions, tasks }: StoredNote): TopicNote {
  return { title, summary, decisions, tasks }
}
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
export function scope(e: Source) {
  // Never fall back from a Feishu thread, root or quote to an entire chat.
  return e.threadId ? 'thread:' + e.threadId : e.root || e.parent ? 'root:' + (e.root || e.parent) : ''
}

function noteId(bot: string, e: Source, note: TopicNote, repositories?: RepositoryPin[]) {
  return digest(
    JSON.stringify([
      bot,
      e.chat,
      scope(e),
      note.title.normalize('NFKC').toLowerCase().trim(),
      ...(repositories ? [repositories, note.summary] : []),
    ]),
  )
}
type Change = {
  topics: (TopicNote & { replaces?: number; merge?: number[] })[]
  forget: { n: number; evidence: string }[]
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
    db.exec(topicSchema.join(';'))
  }
  save(bot: string, e: Source, notes: TopicNote[], repositories?: RepositoryPin[]) {
    if (!e.group || !e.chat || e.platform !== 'feishu') return
    for (const note of notes) if (safe(note)) this.put(bot, e, note, repositories)
  }
  private put(
    bot: string,
    e: Source,
    note: TopicNote,
    repositories?: RepositoryPin[],
    merged: TopicHit[] = [],
  ) {
    const id = noteId(bot, e, note, repositories)
    const stored: StoredNote = { ...visible(note), repositories }
    const old = this.db.prepare('SELECT origin,updated,note FROM group_memory WHERE id=?').get(id)
    const aliases = new Set<string>()
    for (const h of merged) {
      if (h.origin) aliases.add(h.origin)
      for (const link of h.data.replies ?? []) aliases.add(link)
    }
    if (old?.origin) {
      const previous = JSON.parse(String(old.note)) as StoredNote
      for (const link of previous.replies ?? []) aliases.add(link)
      aliases.add(String(old.origin))
    }
    if (aliases.size) stored.replies = [...aliases].slice(-16)
    this.db
      .prepare(
        `INSERT INTO group_memory(id,bot,chat,scope,origin,updated,note) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET origin=excluded.origin,updated=excluded.updated,note=excluded.note`,
      )
      .run(
        id,
        bot,
        e.chat,
        scope(e),
        digest(e.id),
        Math.max(Date.now(), Number(old?.updated ?? 0) + 1),
        JSON.stringify(stored),
      )
  }
  // A quote can refer to our reply instead of the question. Store only hashes,
  // on the managed note itself, so deletion also forgets the reply relationship.
  link(bot: string, chat: string, origin: string, reply: string) {
    try {
      const id = digest(reply)
      this.db
        .prepare(
          "UPDATE group_targets SET reply=? WHERE bot=? AND chat=? AND origin=? AND scope LIKE 'sender:%' AND target IS NOT NULL",
        )
        .run(id, bot, chat, origin)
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
  async recall(
    bot: string,
    e: Source,
    permitted?: (pins: RepositoryPin[]) => boolean,
    retrieval?: AssistantRetrieval,
    signal?: AbortSignal,
  ) {
    const anchor = e.root || e.parent
    const hits = await findTopics(
      this.db,
      bot,
      e,
      {
        scope: scope(e),
        anchor: anchor ? digest(anchor) : '',
        parent: e.parent ? digest(e.parent) : anchor ? digest(anchor) : '',
        shadowed: (note) =>
          !!this.db
            .prepare('SELECT 1 FROM group_memory WHERE id=?')
            .get(noteId(bot, e, note, note.repositories)),
      },
      permitted,
      retrieval,
      signal,
    )
    const memory = hits.map(({ data, root, linked, updated }, i) => ({
      ...visible(data),
      ...(data.repositories ? { sourceHint: true } : {}),
      ...(root ? { readOnly: true } : {}),
      ...(linked ? { linked: true } : {}),
      updated: new Date(updated).toISOString(),
      n: i + 1,
    }))
    const current = () =>
      hits.every(
        (h) =>
          this.db
            .prepare(
              'SELECT 1 FROM group_memory WHERE bot=? AND chat=? AND scope=? AND id=? AND updated=? AND note=?',
            )
            .get(bot, e.chat, h.root ? '' : scope(e), h.id, h.updated, h.note) &&
          (!h.data.repositories || permitted?.(h.data.repositories)),
      )
    return {
      memory,
      current,
      apply: (change: Change, acceptable: (n: TopicNote, prior: TopicNote[]) => boolean) => {
        if (!e.group || !e.chat || e.platform !== 'feishu' || !current()) return false
        // Resolve only turn-local numbers. An omitted candidate, a second
        // reference or an unseen title collision invalidates the entire batch.
        const claimed = new Set<string>()
        const take = (n: number) => {
          const h = hits[n - 1]
          if (!h || h.root || h.data.repositories || claimed.has(h.id)) return
          claimed.add(h.id)
          return h
        }
        const remove: TopicHit[] = []
        for (const { n, evidence } of change.forget) {
          const h = take(n)
          if (!h || !e.text.includes(evidence)) return false
          remove.push(h)
        }
        const writes: { note: TopicNote; merged: TopicHit[] }[] = []
        const targets = new Set<string>()
        for (const { replaces, merge, ...data } of change.topics) {
          if (replaces && merge) return false
          const merged: TopicHit[] = []
          for (const n of merge ?? (replaces ? [replaces] : [])) {
            const h = take(n)
            if (!h) return false
            merged.push(h)
          }
          const note = visible(data)
          if (replaces) note.title = merged[0].data.title
          if (
            !safe(note) ||
            !acceptable(
              note,
              merged.map((h) => visible(h.data)),
            )
          )
            return false
          const id = noteId(bot, e, note)
          if (targets.has(id)) return false
          targets.add(id)
          if (
            this.db.prepare('SELECT 1 FROM group_memory WHERE id=?').get(id) &&
            !merged.some((h) => h.id === id)
          )
            return false
          remove.push(...merged.filter((h) => h.id !== id))
          writes.push({ note, merged })
        }
        // The caller owns the transaction. A failed write rolls back removals.
        for (const h of remove) this.delete(bot, h.id)
        for (const w of writes) this.put(bot, e, w.note, undefined, w.merged)
        return !!(writes.length || remove.length)
      },
    }
  }
  list(bot: string, offset = 0, limit = 200): GroupMemory[] {
    return this.db
      .prepare(
        'SELECT id,chat,scope,updated,note FROM group_memory WHERE bot=? ORDER BY updated DESC,rowid DESC LIMIT ? OFFSET ?',
      )
      .all(bot, limit, offset)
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
      .prepare('SELECT chat,note FROM group_memory WHERE bot=? AND id=? AND updated=?')
      .get(bot, id, updated)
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
}
