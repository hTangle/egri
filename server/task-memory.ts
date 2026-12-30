import type { Hub } from './hub.ts'
import type { Conversation } from './store.ts'
import { privateMode, isGroup } from './agent-memory.ts'
import { safeFact } from './memory-records.ts'
import { privateOutput } from './bot-privacy.ts'

type Item = NonNullable<Conversation['tasks']>[number]

// A remembered task is a reference to a private web conversation. Keep it
// out of the fact index (which is also used by other conversation channels).
function scope(hub: Hub, s: Conversation) {
  if (
    !hub.personalMemory ||
    hub.demo ||
    s.owner !== 'admin' ||
    !s.bot ||
    s.archived ||
    s.inbox ||
    s.links.length ||
    s.replyTo ||
    s.scheduleId ||
    s.agent ||
    s.code ||
    s.codeVersion ||
    s.teamSources?.length ||
    isGroup(s)
  )
    return
  const owner = hub.store.accounts.get('admin')
  const bot = hub.store.bots.get(s.bot)
  if (
    !owner?.enabled ||
    owner.role !== 'admin' ||
    !bot?.enabled ||
    bot.backend !== 'personal' ||
    !hub.canRead(owner, s)
  )
    return
  const mode = privateMode(bot)
  if (mode !== 'off') return mode
}
export function taskMemoryMode(hub: Hub, s: Conversation, item: Item) {
  if (!s.bot || !safeFact(item.title) || privateOutput(item.title, hub.store.bots.get(s.bot))) return
  if (
    item.origin &&
    !hub.store.db
      .prepare(
        "SELECT 1 FROM messages WHERE session=? AND json_extract(json,'$.id')=? AND seq NOT IN (SELECT seq FROM team_retired) AND coalesce(json_extract(json,'$.codeVersion'),'')=''",
      )
      .get(s.id, item.origin)
  )
    return
  return scope(hub, s)
}
export function memoryFlag(hub: Hub, s?: Conversation, item?: Item) {
  if (!s || !item) return
  if (item.remembered) return true
  if (taskMemoryMode(hub, s, item)) return false
}

export function recalledTasks(hub: Hub | undefined, s: Conversation) {
  if (!hub || !scope(hub, s)) return []
  const rows = hub.store.db
    .prepare(
      `SELECT json FROM sessions WHERE json_extract(json,'$.owner')=?
  AND json_extract(json,'$.bot')=? AND id<>? AND json_extract(json,'$.inbox') IS NULL
  AND EXISTS (SELECT 1 FROM json_each(sessions.json,'$.tasks') WHERE json_extract(value,'$.remembered')>0)`,
    )
    .all(s.owner, s.bot!, s.id)
  return rows
    .flatMap((row) => {
      const from = JSON.parse(String(row.json)) as Conversation
      return (from.tasks ?? []).flatMap((task) =>
        task.remembered && !task.paused && taskMemoryMode(hub, from, task)
          ? [{ source: from.id, task }]
          : [],
      )
    })
    .sort(
      (a, b) => Number(a.task.done) - Number(b.task.done) || (b.task.updated ?? 0) - (a.task.updated ?? 0),
    )
    .slice(0, 12)
}
