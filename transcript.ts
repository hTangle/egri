import type { RemoteMessage } from './shared.ts'

// Keep a single row per stream. Completion takes precedence over any live
// snapshot, even if HTTP and SSE deliver their updates out of order.
export function putMessage(rows: Map<string, RemoteMessage>, message: RemoteMessage) {
  const prev = rows.get(message.id)
  if (
    prev &&
    ((prev.step?.revision ?? 0) > (message.step?.revision ?? 0) ||
      (!prev.live && message.live) ||
      (!!prev.live === !!message.live && (prev.seq ?? 0) > (message.seq ?? 0)))
  )
    return
  rows.set(message.id, message)
}

// A Codex Desktop import and the shared app-server's initial thread replay
// use independent row IDs. Only discard the imported copy of a complete,
// ordered prefix from the same thread. A later repeated prompt is a real turn.
export function collapseReplay(rows: RemoteMessage[]): RemoteMessage[] {
  const start = rows[0]?.codex
  if (!start || start.origin !== 'import' || rows[0].seq !== 1 || rows[0].role !== 'user') return rows
  const n = rows.findIndex((m) => m.codex?.origin !== 'import' || m.codex.thread !== start.thread)
  if (n < 2 || rows.length < n * 2 || rows[n - 1].role !== 'agent') return rows
  for (let i = 0; i < n; i++) {
    const original = rows[i]
    const replay = rows[i + n]
    if (
      replay.codex?.origin !== 'native' ||
      replay.codex.thread !== start.thread ||
      original.role !== replay.role ||
      original.text !== replay.text ||
      replay.live ||
      (original.role !== 'agent' && original.role !== 'user')
    )
      return rows
  }
  return rows.slice(n)
}
