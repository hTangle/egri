import { platforms } from '../shared.ts'
import { collapseReplay, putMessage } from '../transcript.ts'
import type { RemoteDetail, RemoteMessage } from '../shared.ts'

export type Row = {
  id: string
  seq: number
  createdAt: number
  invokedAt?: number | null
  localId?: string
  content?: { role?: string; content?: unknown }
}
function obj(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {}
}
function str(v: unknown) {
  return typeof v === 'string' ? v : ''
}
function content(v: unknown): string {
  if (typeof v === 'string') return v
  if (Array.isArray(v))
    return v
      .filter((k) => k?.type === 'text')
      .map((k) => str(k.text))
      .join('\n')
  return str(obj(v).text)
}
// Only visible transcript text goes to a DM. Never forward tool results, hidden reasoning or raw events.
export function visible(row: Row, includeLive = false): RemoteMessage | undefined {
  const payload = row.content?.content,
    p = obj(payload),
    data = obj(p.data)
  const base: Pick<RemoteMessage, 'id' | 'seq' | 'time' | 'codex'> = {
    id: row.id,
    seq: row.seq,
    time: row.invokedAt ?? row.createdAt,
  }
  const match = includeLive && row.localId?.match(/^codex(-desktop)?:([\w-]+):/)
  if (match) base.codex = { thread: match[2], origin: match[1] ? 'import' : 'native' }
  if (
    p.isMeta ||
    p.isSidechain ||
    p.isCompactSummary ||
    data.isMeta ||
    data.isCompactSummary ||
    data.isSidechain ||
    data.parent_tool_use_id ||
    obj(data.scope).role === 'child' ||
    data.scope_role === 'child'
  )
    return
  if (row.content?.role === 'user') {
    const text = content(payload)
    const source = platforms.find((p) => row.localId?.startsWith('egri-' + p + '-'))
    if (text) return { ...base, role: 'user', text, queued: row.invokedAt === null, source }
  }
  if (row.content?.role !== 'agent' && row.content?.role !== 'assistant') return
  if ((p.type === 'codex' && data.type === 'message') || p.type === 'text') {
    const wire = p.type === 'codex' ? data : p
    const text = str(p.type === 'codex' ? data.message : p.text)
    const stream = str(p.type === 'codex' ? data.id : p.streamId)
    if (!text || (wire.streamSnapshot && !stream)) return
    if (wire.live && (!includeLive || !stream)) return
    return {
      ...base,
      ...(stream && includeLive ? { id: 'stream:' + stream } : {}),
      ...(wire.live ? { live: true } : {}),
      role: 'agent',
      text,
    }
  }
  if (p.type === 'codex') {
    if (data.type === 'tool-call') return { ...base, role: 'tool', text: str(data.name) || '工具调用' }
    if (data.type === 'error')
      return { ...base, role: 'error', text: str(data.message) || 'Agent 运行出错' }
  }
  if (p.type === 'output' && data.type === 'assistant') {
    const blocks = obj(data.message).content
    const text = content(blocks)
    const stream = str(data.egriStreamId)
    if (includeLive && /^egri-claude:[\da-f-]{36}$/.test(stream)) base.id = 'stream:' + stream
    if (text) return { ...base, role: 'agent', text }
    if (Array.isArray(blocks)) {
      const tools = blocks.filter((b) => b?.type === 'tool_use').map((b) => str(b.name))
      if (tools.length) return { ...base, role: 'tool', text: tools.join(' · ') }
    }
  }
}

// A cumulative snapshot is replaced by its next version, including the final text.
export function transcript(rows: Row[]) {
  const messages = new Map<string, RemoteMessage>()
  for (const row of rows) {
    const message = visible(row, true)
    if (!message) continue
    putMessage(messages, message)
  }
  return collapseReplay([...messages.values()])
}
export function usage(rows: Row[]): RemoteDetail['tokens'] {
  for (const row of rows.toReversed()) {
    const data = obj(obj(row.content?.content).data)
    if (data.scope_role === 'child') continue
    const info = obj(data.info)
    const v =
      data.type === 'token_count'
        ? obj(
            info.last_token_usage ??
              info.lastTokenUsage ??
              info.last ??
              info.total_token_usage ??
              info.totalTokenUsage ??
              info.total,
          )
        : obj(obj(data.message).usage)
    const input = Number(v.input_tokens ?? v.inputTokens)
    const output = Number(v.output_tokens ?? v.outputTokens)
    if (Number.isFinite(input) && Number.isFinite(output)) {
      return {
        input,
        output,
        context: Number(
          info.contextTokens ?? info.context_tokens ?? v.context_tokens ?? v.contextTokens ?? input,
        ),
        limit: Number(info.model_context_window ?? info.modelContextWindow ?? 0),
      }
    }
  }
}
