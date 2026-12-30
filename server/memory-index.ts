import { terms } from './history-terms.ts'
import type { DatabaseSync } from 'node:sqlite'
import { setImmediate as yieldLoop } from 'node:timers/promises'
import { optionsJoin, withOptions, type OptionRow } from './memory-options.ts'
import { embed, revision, type Embed } from './memory-encoder.ts'
import type { AgentMemory, MemoryTrace } from '../shared.ts'

const model = 'bge-zh-cls-v1:' + revision
const batchSize = 16
const maxCandidates = 6

function cosine(x: Float32Array, y: Float32Array) {
  let score = 0
  for (let i = 0; i < x.length; i++) score += x[i] * y[i]
  return score
}

type Hit = { row: AgentMemory; score: number; anchored: boolean; named: boolean }
type IndexedRow = Omit<AgentMemory, 'localOnly' | 'skill'> &
  OptionRow & { seq: number; vector: Uint8Array | null }
type Scope = { bot: string; owner: string }
type Selection = { records: AgentMemory[]; retrieval?: MemoryTrace['retrieval'] }

// The SQL join scopes the vector scan before ranking. There is no global top-k
// that could displace another user's results. Only versioned facts are cached.
export class MemoryIndex {
  private db: DatabaseSync
  encode: Embed = embed
  constructor(db: DatabaseSync) {
    this.db = db
    db.exec(`
      CREATE TABLE IF NOT EXISTS private_memory_vectors(
        id TEXT PRIMARY KEY, updated INTEGER NOT NULL, model TEXT NOT NULL, vector BLOB NOT NULL);
      CREATE TRIGGER IF NOT EXISTS invalidate_memory_vector AFTER UPDATE ON private_memory
        BEGIN DELETE FROM private_memory_vectors WHERE id=old.id; END;
      CREATE TRIGGER IF NOT EXISTS delete_memory_vector AFTER DELETE ON private_memory
        BEGIN DELETE FROM private_memory_vectors WHERE id=old.id; END;
    `)
  }

  private async vectorsFor(texts: string[], signal: AbortSignal) {
    signal.throwIfAborted()
    try {
      return await this.encode(texts)
    } catch {
      signal.throwIfAborted()
      // Expose local keyword fallback in the trace. Never send the full
      // partition to another service when the encoder is unavailable.
      return undefined
    }
  }

  async select(
    scope: Scope,
    question: string,
    signal: AbortSignal,
    prior?: MemoryTrace,
  ): Promise<Selection> {
    signal.throwIfAborted()
    // Keyset pagination bounds the working set even after years of conversations.
    // No open SQLite cursor is held while the local encoder yields.
    const pageSize = 128
    const scan = this.db.prepare(`
      SELECT m.rowid AS seq,m.id,m.kind,m.source,m.text,m.updated,v.vector,o.localOnly,o.name,o.content
      FROM private_memory m ${optionsJoin} LEFT JOIN private_memory_vectors v
        ON m.id=v.id AND m.updated=v.updated AND v.model=?
      WHERE m.bot=? AND m.owner=? AND COALESCE(o.localOnly,0)=0 AND (m.updated,m.rowid)<(?,?)
      ORDER BY m.updated DESC,m.rowid DESC LIMIT ?`)
    const read = (time: number, id: number) =>
      scan.all(model, scope.bot, scope.owner, time, id, pageSize) as IndexedRow[]
    let batch = read(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
    if (!batch.length) return { records: [] }
    const query = terms(question)
    const save = this.db.prepare(`
      INSERT OR REPLACE INTO private_memory_vectors(id,updated,model,vector)
      SELECT id,updated,?,? FROM private_memory WHERE bot=? AND owner=? AND id=? AND updated=?`)
    // Large imports may need multiple foreground turns. Do not enqueue
    // indexing or another generation when the local budget is exhausted.
    const deadline = performance.now() + 10000
    const queries = await this.vectorsFor(
      [question, '为这个句子生成表示以用于检索相关文章：' + question],
      signal,
    )
    let canEncode = !!queries
    let total = 0,
      indexed = 0
    const hits: Hit[] = []
    const followup =
      /(这|那|上|刚才|之前)(个|条|项|次|面|份|件|种|家|里|一个|一条|的)|\b(that|this|it)\b/i.test(question)

    while (batch.length) {
      signal.throwIfAborted()
      const missing = batch.filter((r) => r.vector?.byteLength !== 512 * 4)
      for (let i = 0; canEncode && i < missing.length && performance.now() < deadline; i += batchSize) {
        const chunk = missing.slice(i, i + batchSize)
        const values = await this.vectorsFor(
          chunk.map((r) => (r.name ? r.name + ' ' + r.text : r.text)),
          signal,
        )
        signal.throwIfAborted()
        if (!values) {
          canEncode = false
          break
        }
        this.db.exec('SAVEPOINT cache_memory_vectors')
        try {
          chunk.forEach((r, j) => {
            const v = values[j]
            const bytes = new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
            if (save.run(model, bytes, scope.bot, scope.owner, r.id, r.updated).changes) r.vector = bytes
          })
        } catch (error) {
          this.db.exec('ROLLBACK TO cache_memory_vectors')
          throw error
        } finally {
          this.db.exec('RELEASE cache_memory_vectors')
        }
      }
      for (const { vector: bytes, seq, ...raw } of batch) {
        const row = withOptions(raw)
        const vector =
          bytes?.byteLength === 512 * 4 ? new Float32Array(bytes.buffer, bytes.byteOffset, 512) : undefined
        if (vector) indexed++
        const similarity =
          queries && vector ? (cosine(queries[0], vector) + cosine(queries[1], vector)) / 2 : 0
        let overlap = 0
        for (const token of terms(row.text)) if (query.has(token)) overlap++
        const referenced =
          followup &&
          ((prior?.saved === row.id && prior.savedVersion === row.updated) ||
            prior?.used.some((ref) => ref.id === row.id && ref.updated === row.updated))
        // Lexical anchors protect exact identifiers. A weak nearest neighbour
        // alone is insufficient: unrelated questions may have no candidates.
        const named = !!row.skill && question.toLowerCase().includes(row.skill.name.toLowerCase())
        const related =
          row.kind === 'relation' &&
          row.text.split('｜').some((s, i) => i !== 1 && s.length >= 2 && question.includes(s))
        const score = referenced ? 1 : similarity + Math.min(0.36, overlap * 0.15)
        hits.push({
          row,
          score: related ? Math.max(1, score) : score,
          named,
          anchored: named || related || !!referenced || overlap > 0,
        })
      }
      // Keep an explicitly invoked method even when a supporting fact ranks far higher.
      hits.sort((a, b) => Number(b.named) - Number(a.named) || b.score - a.score)

      hits.length = Math.min(hits.length, maxCandidates)
      total += batch.length
      if (batch.length < pageSize) break
      if (total % 2048 === 0) await yieldLoop(undefined, { signal })
      const last = batch.at(-1)!
      batch = read(last.updated, last.seq)
    }
    const best = Math.max(0, ...hits.map((h) => h.score))
    const clearLead = hits.length > 1 && best >= 0.39 && best - hits[1].score >= 0.085
    const records = hits
      .filter(
        (h, i) =>
          h.named || (h.score >= best - 0.15 && (h.anchored || h.score >= 0.49 || (i === 0 && clearLead))),
      )
      .map((h) => h.row)
    const mode = !queries ? 'keyword' : indexed === total ? 'semantic' : 'partial'
    return { records, retrieval: { mode, total, selected: records.length } }
  }
}
