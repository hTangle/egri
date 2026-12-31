import { shareableText } from './steps.ts'
import type { DatabaseSync } from 'node:sqlite'
import type { TurnOutcome } from '../../shared.ts'

export type Checkpoint = {
  turn: string
  executing?: number
  grant?: import('./continuation.ts').ResumeGrant
  waiting?: 'restart' | 'exit'
  background?: number
  questions: number
  approvals: number
  snapshot: boolean
  manual?: boolean
}

// Rebuild from durable evidence once at failure/restart. No tool arguments,
// raw CLI messages or earlier turns enter the recovery draft.
export function turnOutcome(
  db: DatabaseSync,
  session: string,
  point: Checkpoint,
  restart = false,
): TurnOutcome {
  const boundary = db
    .prepare(
      "SELECT seq,json_extract(json,'$.time') AS time FROM runtime_messages WHERE session=? AND json_extract(json,'$.id')=? ORDER BY seq DESC LIMIT 1",
    )
    .get(session, point.turn)
  const summary: TurnOutcome = {
    completed: 0,
    failed: 0,
    uncertain: 0,
    ...(point.background ? { background: point.background } : {}),
    approvals: point.approvals,
    questions: point.questions,
    restart,
    manual: point.manual,
  }
  if (boundary) {
    if (!restart && typeof boundary.time === 'number')
      summary.elapsedMs = Math.max(0, Date.now() - boundary.time)
    const steps: NonNullable<TurnOutcome['steps']> = []
    const uncertain: typeof steps = []
    for (const row of db
      .prepare(
        `SELECT json_extract(json,'$.step.status') status,json_extract(json,'$.step.name') name
      FROM runtime_messages WHERE session=? AND seq>? AND json_extract(json,'$.step') IS NOT NULL ORDER BY seq`,
      )
      .iterate(session, boundary.seq)) {
      const name = String(row.name ?? '')
      const safe = /^[\p{L}\d_ .-]{1,64}$/u.test(name) && shareableText('工具名', name) ? name : '工具'
      const status =
        row.status === 'completed' || row.status === 'failed' || row.status === 'denied'
          ? row.status
          : 'uncertain'
      const list = status === 'uncertain' ? uncertain : steps
      list.push({ name: safe, status })
      if (list.length > 8) list.shift()
      if (row.status === 'completed') {
        summary.completed++
        summary.last = safe
      } else if (row.status === 'denied' || row.status === 'failed') summary.failed++
      else summary.uncertain++
    }
    if (steps.length || uncertain.length)
      summary.steps = [...steps.slice(Math.max(0, steps.length + uncertain.length - 8)), ...uncertain]
  }
  if (point.snapshot && !restart)
    summary.files = Number(
      db.prepare('SELECT count(*) n FROM turn_files WHERE session=? AND turn=?').get(session, point.turn)
        ?.n,
    )
  return summary
}
