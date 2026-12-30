import type { DatabaseSync } from 'node:sqlite'
import type { ApprovalAudit, RemoteApproval } from '../../shared.ts'
import { hash } from '../store.ts'

export type FeishuDecision = { source: 'feishu-card' | 'feishu-command'; message: string }
export type Decision = FeishuDecision | { source: 'web' | 'timeout' | 'withdrawn' | 'stopped' }

// This is a journal of decisions, never an input to permission recovery.
// The owner is the only identity allowed by both native HTTP and private egri.
export class ApprovalJournal {
  onChange?:()=>void
  private db: DatabaseSync
  constructor(db: DatabaseSync) {
    this.db = db
    db.exec(`CREATE TABLE IF NOT EXISTS runtime_approval_audit(
      request TEXT PRIMARY KEY, session TEXT NOT NULL, turn TEXT NOT NULL,
      origin TEXT NOT NULL, digest TEXT NOT NULL, created INTEGER NOT NULL,
      source TEXT, actor TEXT, reference TEXT, result TEXT, decided INTEGER);
      CREATE INDEX IF NOT EXISTS pending_approval_audit ON runtime_approval_audit(created) WHERE result IS NULL`)
    if (
      !db
        .prepare('PRAGMA table_info(runtime_approval_audit)')
        .all()
        .some((c) => c.name === 'context')
    )
      db.exec('ALTER TABLE runtime_approval_audit ADD COLUMN context TEXT')
    this.db
      .prepare(
        "UPDATE runtime_approval_audit SET result='closed', source='restart', decided=? WHERE result IS NULL",
      )
      .run(Date.now())
  }
  forTurn(session: string, turn: string, origin: 'web' | 'feishu') {
    return {
      open: ({ id, tool, args, scope }: RemoteApproval) => {
        this.db
          .prepare(
            'INSERT INTO runtime_approval_audit(request,session,turn,origin,digest,created,context) VALUES(?,?,?,?,?,?,?)',
          )
          .run(
            id,
            session,
            turn,
            origin,
            hash(JSON.stringify([tool, args])),
            Date.now(),
            scope ? JSON.stringify(scope) : null,
          )
        this.onChange?.()
      },
      settle: (request: string, via: Decision, result: ApprovalAudit['result']): ApprovalAudit => {
        const at = Date.now()
        const actor = via.source === 'web' || 'message' in via ? 'admin' : null
        const reference = 'message' in via ? hash(via.message) : null
        const row = this.db
          .prepare(
            `UPDATE runtime_approval_audit SET source=?,actor=?,reference=?,result=?,decided=?
          WHERE request=? AND session=? AND turn=? AND result IS NULL RETURNING digest, context`,
          )
          .get(via.source, actor, reference, result, at, request, session, turn)
        if (!row) throw Error('无有效待审批记录')
        this.onChange?.()
        return {
          request,
          origin,
          source: via.source,
          result,
          at,
          digest: String(row.digest),
          ...(row.context
            ? { scope: JSON.parse(String(row.context)) as NonNullable<RemoteApproval['scope']> }
            : {}),
        }
      },
    }
  }
}
