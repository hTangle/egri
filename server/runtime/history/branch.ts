import { codexProvider } from '../../integration-plugins.ts'
import { forkBefore } from '../opencode-api.ts'
import type { DatabaseSync } from 'node:sqlite'
import { ensure, Problem } from '../../hub.ts'
import { inspectCodex, forkOpenCode } from '../inspect-codex.ts'
import { obj, str } from '../protocol.ts'
import type { Session, History } from './index.ts'
import { uuid, type Target } from './types.ts'
import { credential } from '../steps.ts'

export function turns(db: DatabaseSync, id: string) {
  const items = db
    .prepare(
      `SELECT seq,json_extract(json,'$.role') role,json_extract(json,'$.text') text,
    json_extract(json,'$.steeredInto') steer FROM runtime_messages WHERE session=?
    AND json_extract(json,'$.role') IN ('user','agent','error') AND json_extract(json,'$.scheduleReceipt') IS NULL ORDER BY seq`,
    )
    .iterate(id)
  const points: { seq: number; label: string; end: number }[] = []
  let index = 0,
    last: { seq: number; label: string; end: number } | undefined
  let label = ''
  for (const row of items) {
    if (row.role === 'error') {
      last = undefined
      label = ''
      continue
    }
    index++
    if (row.role === 'user' && !row.steer) {
      if (last) points.push(last)
      last = undefined
      const name = String(row.text)
      label = credential.test(name) ? '已隐藏敏感内容' : name.replace(/\s+/g, ' ').slice(0, 85)
    }
    if (row.role === 'agent' && label) last = { seq: Number(row.seq), label, end: index }
  }
  if (last) points.push(last)
  return points
}

export async function compareHistory(
  db: DatabaseSync,
  history: History,
  s: Session,
  target: Target,
  guard: () => void,
) {
  const points = turns(db, s.id)
  const { local, lines, same } = await history.comparison(target, s, guard)
  return {
    common: points.filter((p) => p.end <= same).length,
    local: local.length - same,
    native: lines.length - same,
    points: points.map((p) => ({
      ...p,
      point:
        p.end <= same
          ? target.agent === 'opencode' && p.end === lines.length && p.end === local.length
            ? 'acp-tip'
            : lines[p.end - 1]?.point
          : undefined,
    })),
  }
}

// A rewind creates a separate native branch. Never mutate the source thread,
// its project, its approval policy or a live CLI process.
export async function nativeBranch(s: Session, target: Target, point: string, guard: () => void) {
  const id = s.nativeId,
    dir = s.directory
  if (s.agent === 'opencode' && id && point === 'acp-tip') return forkOpenCode(target, id, guard)
  if (s.agent === 'opencode' && id) return forkBefore(target, id, point, guard)
  ensure(id && uuid.test(id) && uuid.test(point), '该轮次不支持原生分叉', 409)
  try {
    if (s.agent === 'claude') {
      const { forkSession } = await import('@anthropic-ai/claude-agent-sdk')
      guard()
      return (await forkSession(id, { dir, upToMessageId: point })).sessionId
    }
    if (s.agent === 'codex') {
      const gateway = !!s.model && s.model === s.codexGatewayModel
      return await inspectCodex(
        target,
        async (call) => {
          guard()
          const result = await call('thread/fork', {
            threadId: id,
            lastTurnId: point,
            cwd: dir,
            approvalPolicy: 'untrusted',
            sandbox: 'workspace-write',
            model: s.model || undefined,
            modelProvider: gateway ? codexProvider : undefined,
          })
          const thread = obj(result.thread)
          ensure(
            thread.cwd === dir && thread.id !== id && uuid.test(str(thread.id)),
            'Codex 未确认分叉',
            409,
          )
          return str(thread.id)
        },
        gateway,
      )
    }
  } catch (e) {
    if (e instanceof Problem) throw e
  }
  throw new Problem('CLI 未确认原生分叉，请核对原生历史，或选择摘要续接', 409)
}
