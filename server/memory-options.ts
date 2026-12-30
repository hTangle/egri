import type { DatabaseSync } from 'node:sqlite'
import type { AgentMemory, PrivateSkill } from '../shared.ts'

// Keep private guidance separate from the bot configuration, including on shared bots.
// The primary key is the immutable memory ID, scoped again on every read and write.
export function setupOptions(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS private_memory_options(
      id TEXT PRIMARY KEY, bot TEXT NOT NULL, owner TEXT NOT NULL,
      localOnly INTEGER NOT NULL DEFAULT 0, name TEXT COLLATE NOCASE, content TEXT,
      UNIQUE(bot,owner,name)
    );
    CREATE TRIGGER IF NOT EXISTS remove_memory_options AFTER DELETE ON private_memory BEGIN
      DELETE FROM private_memory_options WHERE id=old.id;
    END;
    CREATE TRIGGER IF NOT EXISTS reset_memory_skill AFTER UPDATE OF text,kind ON private_memory BEGIN
      UPDATE private_memory_options SET name=NULL,content=NULL WHERE id=old.id;
    END;
  `)
}

export type OptionRow = { localOnly: number | null; name: string | null; content: string | null }
export function withOptions({
  localOnly,
  name,
  content,
  ...row
}: Omit<AgentMemory, 'localOnly' | 'skill'> & OptionRow): AgentMemory {
  return {
    ...row,
    ...(localOnly ? { localOnly: true } : {}),
    ...(name && content ? { skill: { name, content } } : {}),
  }
}

export const optionsJoin =
  ' LEFT JOIN private_memory_options o ON o.id=m.id AND o.bot=m.bot AND o.owner=m.owner '
export type OptionChange =
  { action: 'access'; localOnly: boolean } | { action: 'skill'; skill: PrivateSkill | null }

export function setOptions(
  db: DatabaseSync,
  bot: string,
  owner: string,
  row: AgentMemory,
  change: OptionChange,
) {
  if (change.action === 'skill' && (row.kind !== 'lesson' || (change.skill && row.localOnly))) return false
  const skill = change.action === 'skill' ? change.skill : row.skill
  const local = change.action === 'access' ? change.localOnly : row.localOnly
  if (change.action === 'access' && !!local === !!row.localOnly) return false
  if (change.action === 'skill' && !change.skill && !row.skill) return false
  if (
    skill &&
    db
      .prepare('SELECT 1 FROM private_memory_options WHERE bot=? AND owner=? AND name=? AND id<>?')
      .get(bot, owner, skill.name, row.id)
  )
    return false
  // Called in one transaction. Bump the version to expire old citations, vectors, reviews and in-flight replies.
  const changed = db
    .prepare('UPDATE private_memory SET updated=? WHERE id=? AND bot=? AND owner=? AND updated=?')
    .run(Math.max(Date.now(), row.updated + 1), row.id, bot, owner, row.updated)
  if (!changed.changes) return false
  if (!local && !skill)
    db.prepare('DELETE FROM private_memory_options WHERE bot=? AND owner=? AND id=?').run(
      bot,
      owner,
      row.id,
    )
  else
    db.prepare(
      `INSERT INTO private_memory_options(id,bot,owner,localOnly,name,content) VALUES(?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET localOnly=excluded.localOnly,name=excluded.name,content=excluded.content`,
    ).run(row.id, bot, owner, local ? 1 : 0, skill?.name ?? null, skill?.content ?? null)
  return true
}
