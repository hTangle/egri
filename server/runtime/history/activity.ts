import type { DatabaseSync } from 'node:sqlite'
import type { SessionMessage } from '@anthropic-ai/claude-agent-sdk'
import type { RemoteMessage, TurnUsage } from '../../../shared.ts'
import { ensure, Problem } from '../../hub.ts'
import { obj, str } from '../protocol.ts'
import { Steps, toolText } from '../steps.ts'
import { claudeUsage } from '../usage.ts'
import { originalQuestion, splitTitle } from '../title.ts'
import { texts, maxBytes, uuid, missing, changed } from './types.ts'
import type { Session } from './index.ts'

const stamp = (row: SessionMessage) => Date.parse(str(obj(row).timestamp))
const parts = (row: SessionMessage) => {
  const content = obj(row.message).content
  return Array.isArray(content) ? content.map(obj) : []
}
const mismatch = '无法唯一匹配这轮原生记录，已保留原审批摘要'
export function traceBounds(rows: SessionMessage[], user: RemoteMessage, answer: RemoteMessage) {
  function locate(needle: RemoteMessage, role: string) {
    const candidates = rows.flatMap((row, index) => {
      if (
        row.type !== role ||
        row.parent_tool_use_id ||
        row.parent_agent_id ||
        Math.abs(stamp(row) - needle.time) > 120000 ||
        !Number.isFinite(stamp(row))
      )
        return []
      const chunks = texts(obj(row.message).content)
      // Egri stores the visible conversation, while the native first turn can
      // still contain the title request and the title header/footer.
      const visible =
        role === 'user'
          ? [originalQuestion(chunks.join('\n'))]
          : chunks.map((text) => splitTitle(text).body)
      return visible.some((text) => text.trim() === needle.text.trim()) ? [index] : []
    })
    ensure(candidates.length === 1, mismatch, 409)
    return candidates[0]
  }
  const from = locate(user, 'user'),
    to = locate(answer, 'assistant')
  ensure(from < to && stamp(rows[from]) <= stamp(rows[to]), mismatch, 409)
  for (const row of rows.slice(from + 1, to)) {
    if (row.type === 'user' && !row.parent_tool_use_id && !row.parent_agent_id)
      ensure(!texts(obj(row.message).content).some((text) => text.trim()), mismatch, 409)
  }
  return rows.slice(from, to + 1)
}

export function traceRows(main: SessionMessage[], children: SessionMessage[][]) {
  const steps = new Steps()
  const seen = new Set<string>()
  let usage: TurnUsage | undefined
  for (const [n, rows] of [main, ...children].entries()) {
    for (const row of rows) {
      const time = stamp(row)
      if (!Number.isFinite(time) || time < stamp(main[0]) || time > stamp(main.at(-1)!)) continue
      for (const part of parts(row)) {
        if (row.type === 'assistant' && part.type === 'tool_use' && str(part.id)) {
          steps.update(n + '/' + part.id, { name: str(part.name), child: n > 0, input: part.input }, time)
        }
        if (row.type === 'user' && part.type === 'tool_result' && str(part.tool_use_id)) {
          steps.update(
            n + '/' + part.tool_use_id,
            { status: part.is_error ? 'failed' : 'completed', output: toolText(part.content) },
            time,
          )
        }
      }
      const message = obj(row.message)
      if (n || row.type !== 'assistant' || !message.usage) continue
      const key = str(message.id) || row.uuid
      if (seen.has(key)) continue
      seen.add(key)
      const next = claudeUsage(obj(message.usage))
      if (next.input === undefined || next.output === undefined || !next.input) continue
      usage = {
        input: (usage?.input ?? 0) + next.input,
        output: (usage?.output ?? 0) + next.output,
        cacheRead: next.cacheRead == null ? undefined : (usage?.cacheRead ?? 0) + next.cacheRead,
        cacheWrite: next.cacheWrite == null ? undefined : (usage?.cacheWrite ?? 0) + next.cacheWrite,
        context: next.input + next.output,
      }
    }
  }
  steps.finish(false)
  const messages = steps.values().sort((a, b) => a.time - b.time)
  ensure(messages.length, mismatch, 409)
  return { messages, usage }
}

// Legacy approvals had no native tool ID. Never pair approvals with commands by order.
export async function legacyTrace(db: DatabaseSync, s: Session, seq: number, guard: () => void) {
  const id = s.nativeId,
    dir = s.directory
  ensure(
    s.agent === 'claude' && id && uuid.test(id) && !s.thinking,
    '仅支持空闲的 Claude Code 历史会话',
    409,
  )
  const tool = db.prepare('SELECT json FROM runtime_messages WHERE session=? AND seq=?').get(s.id, seq)
  ensure(tool, missing, 404)
  const old = JSON.parse(String(tool.json))
  ensure(old.role === 'tool' && !old.step, '请选择旧版工具记录')
  const prompt = db
    .prepare(
      `SELECT seq,json FROM runtime_messages WHERE session=? AND seq<? AND json_extract(json,'$.role')='user' ORDER BY seq DESC LIMIT 1`,
    )
    .get(s.id, seq)
  const end = db
    .prepare(
      `SELECT seq,json FROM runtime_messages WHERE session=? AND seq>? AND json_extract(json,'$.role') IN ('user','agent','error') ORDER BY seq LIMIT 1`,
    )
    .get(s.id, seq)
  ensure(prompt && end, mismatch, 409)
  const user = JSON.parse(String(prompt.json)),
    answer = JSON.parse(String(end.json))
  ensure(answer.role === 'agent', mismatch, 409)
  const latest = !db
    .prepare('SELECT 1 FROM runtime_messages WHERE session=? AND seq>? LIMIT 1')
    .get(s.id, end.seq)
  try {
    const { getSessionInfo, getSessionMessages, getSubagentMessages, listSubagents } =
      await import('@anthropic-ai/claude-agent-sdk')
    const info = await getSessionInfo(id, { dir })
    ensure(
      info &&
        info.sessionId === id &&
        info.cwd === dir &&
        !info.archived &&
        (info.fileSize ?? 0) <= maxBytes,
      missing,
      404,
    )
    const rows = await getSessionMessages(id, { dir })
    ensure(
      rows.every((r) => r.session_id === id),
      mismatch,
      409,
    )
    const main = traceBounds(rows, user, answer)
    const results = main
      .flatMap(parts)
      .filter((p) => p.type === 'tool_result')
      .map((p) => toolText(p.content) || '')
    const children: SessionMessage[][] = []
    let bytes = 0
    for (const agent of await listSubagents(id, { dir })) {
      if (!/^[a-z0-9_-]{6,120}$/i.test(agent) || !results.some((text) => text.includes(agent))) continue
      guard()
      ensure(children.length < 32, mismatch, 413)
      const child = await getSubagentMessages(id, agent, { dir, limit: 2000 })
      bytes += Buffer.byteLength(JSON.stringify(child))
      ensure(
        bytes <= maxBytes && child.length < 2000 && child.every((r) => r.session_id === id),
        mismatch,
        409,
      )
      children.push(child)
    }
    const after = await getSessionInfo(id, { dir })
    guard()
    ensure(
      after &&
        after.sessionId === id &&
        after.cwd === dir &&
        !after.archived &&
        after.lastModified === info.lastModified &&
        after.fileSize === info.fileSize,
      changed,
      409,
    )
    return { ...traceRows(main, children), latest }
  } catch (e) {
    if (e instanceof Problem) throw e
    throw new Problem('无法读取原生工具记录，请确认 Claude 会话仍在本机', 409)
  }
}
