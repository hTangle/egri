import type { MessagePage, RemoteDetail, RemoteMessage } from '../shared.ts'
import { collapseReplay, putMessage } from '../transcript.ts'

// The remote service emits cumulative snapshots. Keep the first position of each stream,
// even if a later chunk arrives while a full detail request is in flight.
export function mergeMessages(base: RemoteMessage[], updates: RemoteMessage[]) {
  const rows = new Map(base.map((m) => [m.id, m]))
  for (const m of updates) putMessage(rows, m)
  return collapseReplay([...rows.values()])
}

export type View = RemoteDetail & { expanded?: boolean }

export function prepend(view: View, page: MessagePage): View {
  if (view.epoch !== page.epoch) return view
  return {
    ...view,
    expanded: true,
    before: page.before,
    messages: mergeMessages(page.messages, view.messages),
  }
}

export function reconcile(
  prev: View | undefined,
  next: RemoteDetail,
  duringRead: RemoteMessage[],
  timeline = false,
): View {
  const current = { ...next, messages: mergeMessages(next.messages, duringRead) }
  if (
    !prev ||
    (!prev.expanded && !timeline) ||
    !next.before ||
    prev.session.id !== next.session.id ||
    prev.epoch !== next.epoch
  )
    return current
  // Native pages are append-only. Retain the visible prefix as the window advances,
  // but require overlap at the page boundary, not just a recent SSE event.
  const ids = timeline ? new Set([next.messages[0]?.id]) : new Set(next.messages.map((m) => m.id))
  const overlap = prev.messages.findIndex((m) => !m.queued && ids.has(m.id))
  if (overlap < 0 || (timeline && !overlap)) return current
  return prepend(current, {
    epoch: prev.epoch,
    before: prev.before,
    messages: prev.messages.slice(0, overlap),
  })
}
