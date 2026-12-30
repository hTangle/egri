import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { AgentMemory, MemoryReview } from '../shared.ts'

const scope = ` FROM private_memory_reviews r JOIN private_memory m
  ON m.id=r.target AND m.updated=r.updated AND m.owner=r.owner AND m.bot=r.bot
  WHERE r.bot=? AND r.owner=?`

// Proposals are separate from searchable facts. Keep neither the old text nor
// the source message here. Editing a target invalidates its proposal permanently.
export class MemoryReviews {
  private db: DatabaseSync
  constructor(db: DatabaseSync) {
    this.db = db
    db.exec(`
      CREATE TABLE IF NOT EXISTS private_memory_reviews(
        id TEXT PRIMARY KEY, bot TEXT NOT NULL, owner TEXT NOT NULL, target TEXT NOT NULL,
        updated INTEGER NOT NULL, proposal TEXT NOT NULL, UNIQUE(bot,owner,target)
      );
    `)
    for (const event of ['UPDATE', 'DELETE']) {
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS expire_memory_review_${event} AFTER ${event} ON private_memory BEGIN
          DELETE FROM private_memory_reviews WHERE bot=old.bot AND owner=old.owner AND target=old.id;
        END;
      `)
    }
  }

  // Called inside the turn transaction. Replacing a proposal invalidates any open dialog's old ID.
  queue(bot: string, owner: string, changes: { row: AgentMemory; text: string }[]) {
    const put = this.db.prepare(
      'INSERT OR REPLACE INTO private_memory_reviews (id,bot,owner,target,updated,proposal) VALUES(?,?,?,?,?,?)',
    )
    for (const { row, text } of changes) put.run(randomUUID(), bot, owner, row.id, row.updated, text)
  }
  has(bot: string, owner: string, target: string) {
    return !!this.db
      .prepare('SELECT 1 FROM private_memory_reviews WHERE bot=? AND owner=? AND target=?')
      .get(bot, owner, target)
  }
  page(bot: string, owner: string) {
    const reviewCount = Number(
      this.db
        .prepare('SELECT count(*) n FROM private_memory_reviews WHERE bot=? AND owner=?')
        .get(bot, owner)?.n,
    )
    if (!reviewCount) return {}
    const reviews = this.db
      .prepare(
        'SELECT r.id,m.kind,m.text AS before,r.proposal AS after' + scope + ' ORDER BY r.rowid LIMIT 6',
      )
      .all(bot, owner) as MemoryReview[]
    return { reviews, reviewCount }
  }
  get(bot: string, owner: string, id: string) {
    return this.db
      .prepare('SELECT r.target,r.updated,r.proposal,m.kind,m.source' + scope + ' AND r.id=?')
      .get(bot, owner, id) as
      (Pick<AgentMemory, 'kind' | 'source' | 'updated'> & { target: string; proposal: string }) | undefined
  }
  dismiss(bot: string, owner: string, id: string) {
    return !!this.db
      .prepare('DELETE FROM private_memory_reviews WHERE bot=? AND owner=? AND id=?')
      .run(bot, owner, id).changes
  }
}
