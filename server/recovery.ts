import { randomUUID } from 'node:crypto'
import { Records } from './store.ts'
import type { Hub } from './hub.ts'
import type { Source } from '../shared.ts'

export const recoveryWindow = 24 * 3600_000
export const automaticWindow = 600_000
type Item = { id: string; scope: string; time: number; event: Source; review?: string }
type Entry = { id: string; time: number; kind: string; detail: string }
export function report(hub: Pick<Hub, 'store'>, kind: string, detail: string) {
  const records = new Records<Entry>(hub.store.db, 'recovery_log')
  records.put({ id: randomUUID(), kind, time: Date.now(), detail })
  records.db.exec(
    'DELETE FROM recovery_log WHERE rowid NOT IN (SELECT rowid FROM recovery_log ORDER BY rowid DESC LIMIT 50)',
  )
}
export function reviewKey(event: Source, fromHistory: boolean) {
  return (fromHistory && event.imageKeys) || (event.created && event.created < Date.now() - automaticWindow)
    ? randomUUID()
    : undefined
}
// The original receipt remains reserved even when the owner discards a late message.
export function reviewRows<T extends Item>(
  rows: Records<T>,
  valid: (event: Source) => { scope: string; session: string } | undefined,
  action?: { key: string; allow: boolean },
) {
  const result = []
  for (const item of rows.all()) {
    if (!item.review) continue
    const route = valid(item.event)
    if (
      !route ||
      route.scope !== item.scope ||
      (item.event.created ?? item.time) < Date.now() - recoveryWindow
    ) {
      rows.delete(item.id)
      continue
    }
    if (action && item.review === action.key) {
      if (action.allow) rows.put({ ...item, review: undefined, time: Date.now() })
      else rows.delete(item.id)
      return [item.review]
    }
    if (!action)
      result.push({
        key: item.review,
        session: route.session,
        time: item.event.created ?? item.time,
        text: item.event.text,
        images: item.event.imageKeys?.length ?? 0,
      })
  }
  return result
}
