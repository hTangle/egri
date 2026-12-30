import { ensure } from '../../hub.ts'
import { obj } from '../protocol.ts'
import { changed, entry, maxBytes, maxEntries, missing, texts, transcript, uuid } from './types.ts'
import type { Line, Reader } from './types.ts'
import type { SDKSessionInfo, SessionMessage } from '@anthropic-ai/claude-agent-sdk'

function summary(info: SDKSessionInfo) {
  return entry(info.sessionId, info.customTitle || info.summary, info.firstPrompt || '', info.lastModified)
}

export function claudeLines(messages: SessionMessage[], id: string, points = false) {
  const lines: Line[] = []
  const seen = new Set<string>()
  for (const row of messages) {
    ensure(row.session_id === id, missing, 409)
    if (row.parent_tool_use_id || row.parent_agent_id || row.type === 'system' || seen.has(row.uuid))
      continue
    seen.add(row.uuid)
    const msg = obj(row.message)
    if (msg.role !== row.type) continue
    const timestamp = obj(row).timestamp
    const time = typeof timestamp === 'string' ? Date.parse(timestamp) : Number(timestamp)
    const text = texts(msg.content)
    for (const part of row.type === 'user' ? [text.join('\n')] : text)
      lines.push({
        ...(points && row.type === 'assistant' && uuid.test(row.uuid) ? { point: row.uuid } : {}),
        role: row.type === 'user' ? 'user' : 'agent',
        text: part,
        time: Number.isFinite(time) ? time : 0,
      })
  }
  return lines
}

export const claudeHistory: Reader = {
  async list({ directory: dir }) {
    const { listSessions } = await import('@anthropic-ai/claude-agent-sdk')
    const rows = await listSessions({
      dir,
      includeWorktrees: false,
      includeProgrammatic: true,
      limit: maxEntries,
    })
    return rows.filter((s) => s.cwd === dir && uuid.test(s.sessionId) && !s.archived).map(summary)
  },
  async read({ directory: dir }, id) {
    ensure(uuid.test(id), missing, 404)
    const { getSessionInfo, getSessionMessages } = await import('@anthropic-ai/claude-agent-sdk')
    const info = await getSessionInfo(id, { dir })
    ensure(info && info.cwd === dir && info.sessionId === id && !info.archived, missing, 404)
    ensure((info.fileSize ?? 0) <= maxBytes, 'Claude 会话文件过大，未导入', 413)
    const rows = await getSessionMessages(id, { dir })
    const after = await getSessionInfo(id, { dir })
    ensure(
      after &&
        after.cwd === dir &&
        after.sessionId === id &&
        !after.archived &&
        after.lastModified === info.lastModified &&
        after.fileSize === info.fileSize,
      changed,
      409,
    )
    return transcript(summary(info), claudeLines(rows, id, true))
  },
}
