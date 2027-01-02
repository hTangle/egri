import { setImmediate as yieldLoop } from 'node:timers/promises'
import type { DatabaseSync } from 'node:sqlite'
import type { Source } from '../shared.ts'
import { similarity, type AssistantRetrieval } from './assistant-retrieval.ts'
import { terms } from './history-terms.ts'
import { revision } from './memory-encoder.ts'
import type { StoredNote, RepositoryPin } from './group-memory.ts'

// Scope and repository access are checked before scoring or indexing. Keep
// private memory entirely separate, including its embedding cache.
export const topicSchema = [
  'CREATE INDEX IF NOT EXISTS topic_scope ON group_memory(bot,chat,scope,updated)',
  'CREATE TABLE IF NOT EXISTS topic_vectors(id TEXT PRIMARY KEY, updated INTEGER NOT NULL, model TEXT NOT NULL, vector BLOB NOT NULL)',
  'CREATE TRIGGER IF NOT EXISTS topic_delete AFTER DELETE ON group_memory BEGIN DELETE FROM topic_vectors WHERE id=old.id; END',
  'CREATE TRIGGER IF NOT EXISTS topic_edit AFTER UPDATE OF updated ON group_memory BEGIN DELETE FROM topic_vectors WHERE id=old.id; END',
]

type Row = {
  id: string
  seq: number
  updated: number
  origin: string | null
  note: string
  vector: Uint8Array | null
}
export type TopicHit = Omit<Row, 'vector'> & { data: StoredNote; root: boolean; linked: boolean }
const model = 'topics-v1:' + revision
const size = 512
const page = 128
const budget = 8
const describe = (n: StoredNote) => [n.title, n.summary, ...n.decisions, ...n.tasks].join('\n')
type Scored = { hit: TopicHit; score: number }
const best = (a: Scored, b: Scored) =>
  b.score - a.score || b.hit.updated - a.hit.updated || b.hit.seq - a.hit.seq

export async function findTopics(
  db: DatabaseSync,
  bot: string,
  e: Source,
  {
    scope,
    anchor,
    parent,
    shadowed,
  }: { scope: string; anchor: string; parent: string; shadowed: (note: StoredNote) => boolean },
  permitted?: (pins: RepositoryPin[]) => boolean,
  retrieval?: AssistantRetrieval,
  signal?: AbortSignal,
) {
  if (!e.group || !e.chat || e.platform !== 'feishu') return []
  const query = terms(e.text)
  const normalized = e.text.normalize('NFKC').toLowerCase()
  let embedding = retrieval?.get(e)?.vector
  let encoder = retrieval?.encode
  const cache = db.prepare(`INSERT OR REPLACE INTO topic_vectors(id,updated,model,vector)
    SELECT id,updated,?,? FROM group_memory WHERE bot=? AND chat=? AND scope=? AND id=? AND updated=? AND note=?`)
  // Only missing vectors use the local encoder. On a cold import, continue
  // with lexical retrieval and fill the remaining gaps on subsequent turns.
  const until = performance.now() + 10000
  const recent: TopicHit[] = []
  const hits: Scored[] = []
  for (const root of scope && anchor ? [false, true] : [false]) {
    const partition = root ? '' : scope
    const scan = db.prepare(`SELECT g.id,g.rowid seq,g.updated,g.origin,g.note,v.vector
      FROM group_memory g LEFT JOIN topic_vectors v ON v.id=g.id AND v.updated=g.updated AND v.model=?
      WHERE g.bot=? AND g.chat=? AND g.scope=? AND (g.updated,g.rowid)<(?,?)
      ${root ? 'AND (g.origin=? OR instr(g.note,?)>0)' : ''}
      ORDER BY g.updated DESC,g.rowid DESC LIMIT ?`)
    let time = Number.MAX_SAFE_INTEGER,
      seq = time
    while (true) {
      signal?.throwIfAborted()
      const rows = scan.all(
        model,
        bot,
        e.chat,
        partition,
        time,
        seq,
        ...(root ? [anchor, anchor] : []),
        page,
      ) as Row[]
      const batch = rows.flatMap(({ vector, ...row }) => {
        const data = JSON.parse(row.note) as StoredNote
        const ref = root ? anchor : parent
        const linked = !!ref && (row.origin === ref || !!data.replies?.includes(ref))
        if ((root && !linked) || (data.repositories && !permitted?.(data.repositories))) return []
        const hit = { ...row, data, root, linked }
        // An existing thread revision takes precedence over its original question.
        if (root && shadowed(data)) return []
        return [{ hit, vector, text: describe(data) }]
      })
      // With only recent context, ranking cannot add any candidates.
      if (!root && rows.length < page && batch.length + recent.length <= 2 && !hits.length) {
        recent.push(...batch.map((r) => r.hit))
        break
      }
      if (batch.length && encoder && !embedding) {
        try {
          embedding = (await encoder([e.text.slice(0, 500)]))[0]
        } catch {
          encoder = undefined
        }
      }
      const missing = batch.filter((r) => r.vector?.byteLength !== size * 4)
      for (let i = 0; encoder && embedding && i < missing.length && performance.now() < until; i += 16) {
        signal?.throwIfAborted()
        const chunk = missing.slice(i, i + 16)
        try {
          const values = await encoder(chunk.map((r) => r.text))
          signal?.throwIfAborted()
          chunk.forEach((r, j) => {
            const v = values[j]
            if (v?.length !== size) return
            r.vector = new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
            cache.run(model, r.vector, bot, e.chat, partition, r.hit.id, r.hit.updated, r.hit.note)
          })
        } catch {
          signal?.throwIfAborted()
          encoder = undefined
        }
      }
      for (const { hit, vector, text } of batch) {
        if (!root && recent.length < 2) recent.push(hit)
        let overlap = 0
        for (const token of terms(text)) if (query.has(token)) overlap++
        const semantic =
          embedding?.length === size && vector?.byteLength === size * 4
            ? similarity(embedding, new Float32Array(vector.buffer, vector.byteOffset, size))
            : 0
        const title = hit.data.title.normalize('NFKC').toLowerCase().trim()
        const exact = title.length > 1 && normalized.includes(title)
        if (hit.linked || exact || overlap || semantic >= 0.45)
          hits.push({
            hit,
            score: (hit.linked ? 4 : 0) + (exact ? 1.5 : 0) + semantic + Math.min(0.5, overlap * 0.15),
          })
      }
      hits.sort(best)
      hits.length = Math.min(hits.length, budget)
      if (rows.length < page) break
      time = rows.at(-1)!.updated
      seq = rows.at(-1)!.seq
      await yieldLoop()
    }
  }
  signal?.throwIfAborted()
  // Keep direct replies and recent conversational context even for short
  // pronouns. The budget limits prompt size only, never stored history.
  const result = new Set([
    ...hits.filter((h) => h.hit.linked).map((h) => h.hit),
    ...recent,
    ...hits.map((h) => h.hit),
  ])
  return [...result].slice(0, budget)
}
