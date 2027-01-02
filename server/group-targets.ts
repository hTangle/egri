import type { Bot, Source } from '../shared.ts'
import { hash, type Store } from './store.ts'
import { scope } from './group-memory.ts'
import { environmentId } from './assistant-environment.ts'

// Only a successful, authorized read can mint a receipt. A topic summary,
// quoted message, retrieved URL or model argument can never supply a target.
export function groupTarget(store: Store, bot: Bot, event: Source, pin: string) {
  const { chat, text } = event
  const rule =
    bot.rules.find((r) => r.platform === event.platform && r.chat === chat) ?? bot.defaultGroupRule
  const explicit = environmentId(text)
  if (!rule?.memory || !rule.groupContext) return
  // A plain group timeline has no trustworthy topic identifier. Do not let
  // one sender silently change the destination of another sender's request.
  const topic = scope(event)
  const key = [bot.id, chat, topic ? hash(topic) : 'sender:' + hash(event.sender)]
  const row = () =>
    store.db
      .prepare('SELECT origin,target FROM group_targets WHERE bot=? AND chat=? AND scope=? AND pin=?')
      .get(...key, pin)
  if (
    explicit ||
    /\b[a-f0-9]{24}\b|\benv[_ -]?id\s*[:=]|\benvironment\s*id\s*[:=]|环境\s*(?:编号|ID)\s*[:：=]/i.test(
      text,
    )
  ) {
    // Reserve before the first asynchronous call. A malformed, ambiguous or
    // failed switch must not leave the previous target silently selected.
    const origin = hash(event.id)
    store.db
      .prepare(
        `INSERT INTO group_targets(bot,chat,scope,pin,origin,created,target) VALUES(?,?,?,?,?,?,NULL)
      ON CONFLICT(bot,chat,scope) DO UPDATE SET pin=excluded.pin,origin=excluded.origin,reply=NULL,created=excluded.created,target=NULL
      WHERE excluded.created>=group_targets.created`,
      )
      .run(...key, pin, origin, event.created ?? Date.now())
    if (!explicit) return
    return {
      valid: () => row()?.origin === origin,
      confirm: () =>
        store.db
          .prepare(
            'UPDATE group_targets SET target=? WHERE bot=? AND chat=? AND scope=? AND pin=? AND origin=? AND target IS NULL',
          )
          .run(explicit, ...key, pin, origin),
    }
  }
  const anchor = event.root || (!event.threadId && event.parent)
  if (anchor && !row()) {
    // A group message may become the root of a thread after the first
    // answer. Only the platform's exact root or a confirmed reply links it.
    const link = hash(anchor)
    store.db
      .prepare(
        `INSERT OR IGNORE INTO group_targets(bot,chat,scope,pin,origin,created,target)
      SELECT bot,chat,?,pin,origin,created,target FROM group_targets
      WHERE bot=? AND chat=? AND pin=? AND scope LIKE 'sender:%' AND target IS NOT NULL AND (origin=? OR reply=?)`,
      )
      .run(key[2], bot.id, chat, pin, link, link)
  }
  const saved = row()
  const id = saved?.target
  if (!saved || typeof id !== 'string' || !/^[a-f0-9]{24}$/.test(id)) return
  return {
    id,
    valid: () => {
      const live = row()
      return live?.origin === saved.origin && live?.target === id
    },
  }
}
