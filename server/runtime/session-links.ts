import type { DatabaseSync } from 'node:sqlite'
import { reviewLinks, reviewUrl, type MergeRequest } from '../code/merge-request.ts'

type Mention = { mr: MergeRequest; time: number; seq: number; position: number }

// Dialogue is append-only. Cache just canonical MR identifiers, independently
// of the timeline page. Tool arguments and output never create sidebar links.
export class SessionLinks {
  private seen = new Map<
    string,
    { seq: number; links: Map<string, Mention>; sorted?: (MergeRequest & { url: string })[] }
  >()
  read(db: DatabaseSync, id: string) {
    const index = this.seen.get(id) ?? { seq: 0, links: new Map<string, Mention>(), sorted: undefined }
    const rows = db
      .prepare(
        `SELECT seq, CASE WHEN instr(json,'/merge_requests/') AND
      json_extract(json,'$.role') IN ('user','agent') THEN json_extract(json,'$.text') END AS text,
      CASE WHEN instr(json,'/merge_requests/') THEN json_extract(json,'$.time') END AS time
      FROM runtime_messages WHERE session=? AND seq>? ORDER BY seq`,
      )
      .iterate(id, index.seq)
    for (const row of rows) {
      index.seq = Number(row.seq)
      if (typeof row.text !== 'string') continue
      const time = typeof row.time === 'number' && Number.isFinite(row.time) ? row.time : 0
      for (const [position, mr] of reviewLinks(row.text, Infinity).entries()) {
        const key = mr.repo + '!' + mr.number
        if ((index.links.get(key)?.time ?? 0) > time) continue
        index.links.set(key, { mr, time, seq: index.seq, position })
        index.sorted = undefined
      }
    }
    this.seen.delete(id)
    this.seen.set(id, index)
    if (this.seen.size > 48) this.seen.delete(this.seen.keys().next().value!)
    if (!index.links.size) return
    return (index.sorted ??= [...index.links.values()]
      .sort((a, b) => b.time - a.time || b.seq - a.seq || b.position - a.position)
      .map(({ mr }) => ({ ...mr, url: reviewUrl(mr) })))
  }
}
