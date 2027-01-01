import type { DatabaseSync } from 'node:sqlite'
import type { MessagePage, RemoteMessage } from '../../shared.ts'
import { ensure } from '../hub.ts'

// Don't resend large commands and results on every detail poll. Only project already
// sanitized, persisted steps. A live step still receives its normal SSE updates.
function compact(row: RemoteMessage) {
  const step = row.step
  if (!step || step.status === 'running') return
  const { input = '', command = '', output = '' } = step
  if (input.length + command.length + output.length <= 320) return
  row.stepPreview = (command || input).replace(/\s+/g, ' ').slice(0, 130)
  row.step = {
    name: step.name,
    revision: step.revision,
    status: step.status,
    child: step.child,
    nativeTimeout: step.nativeTimeout,
  }
}

export function timeline(db: DatabaseSync, id: string, before = Number.MAX_SAFE_INTEGER): MessagePage {
  const messages: RemoteMessage[] = []
  let steps = 0
  let more = false
  const rows = db.prepare(
    'SELECT seq,json FROM runtime_messages WHERE session=? AND seq<? ORDER BY seq DESC',
  )
  for (const row of rows.iterate(id, before)) {
    const last = messages.at(-1)
    // Prefer a turn boundary, with a bounded response even for a very long
    // turn. The cursor always points to the next part of the same transcript.
    if (
      messages.length - steps >= 200 ||
      steps >= 2000 ||
      (steps >= 1000 && last?.role === 'user' && !last.steeredInto)
    ) {
      more = true
      break
    }
    const m: RemoteMessage = JSON.parse(String(row.json))
    m.seq = Number(row.seq)
    if (m.step) {
      steps++
      compact(m)
    }
    messages.push(m)
  }
  messages.reverse()
  const first = messages[0]
  return { messages, epoch: 0, before: more ? { seq: first.seq!, at: first.time, epoch: 0 } : undefined }
}

export function stepDetail(db: DatabaseSync, id: string, seq: number) {
  const row = db.prepare('SELECT json FROM runtime_messages WHERE session=? AND seq=?').get(id, seq)
  const m: RemoteMessage | undefined = row && JSON.parse(String(row.json))
  ensure(m?.role === 'tool' && m.step, '找不到该执行步骤', 404)
  return m.step
}
