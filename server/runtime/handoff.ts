import type { DatabaseSync } from 'node:sqlite'
import type { RemoteMessage } from '../../shared.ts'
import { ensure } from '../hub.ts'
import { credential } from './steps.ts'
import type { Session } from './history/index.ts'

// Local, extractive draft. Do not forward tool arguments, outputs, attachments,
// credentials, queued instructions or approval data into the next context.
function excerpt(text: string, size: number) {
  if (credential.test(text)) return '（可能含凭据，已省略）'
  const safe = text
    .replace(/```[\s\S]*?(?:```|$)/g, '（代码块已省略）')
    .replace(/\s+/g, ' ')
    .trim()
  if (safe.length <= size) return safe
  return safe.slice(0, Math.floor(size * 0.6)) + ' … ' + safe.slice(-Math.floor(size * 0.4))
}

export function handoffDraft(db: DatabaseSync, s: Session, through = Number.MAX_SAFE_INTEGER) {
  const recent = db
    .prepare(
      `SELECT seq,json FROM runtime_messages WHERE session=? AND seq<=? AND json_extract(json,'$.role') IN ('user','agent','error')
     ORDER BY seq DESC LIMIT 20`,
    )
    .all(s.id, through)
    .map((row) => ({ ...(JSON.parse(String(row.json)) as RemoteMessage), seq: Number(row.seq) }))
  const first = db
    .prepare(
      `SELECT seq,json_extract(json,'$.text') AS text FROM runtime_messages
     WHERE session=? AND json_extract(json,'$.role')='user' ORDER BY seq LIMIT 1`,
    )
    .get(s.id)
  ensure(first, '会话里还没有可交接的任务', 409)
  const last = db
    .prepare(
      `SELECT seq,json_extract(json,'$.text') AS text FROM runtime_messages
     WHERE session=? AND seq<=? AND json_extract(json,'$.role')='user'
       AND json_extract(json,'$.steeredInto') IS NULL
       AND trim(json_extract(json,'$.text')) <> '/compact'
       AND trim(json_extract(json,'$.text')) NOT LIKE '/compact %'
     ORDER BY seq DESC LIMIT 1`,
    )
    .get(s.id, through)
  const update = recent.find((row) => row.role === 'agent' && !row.scheduleReceipt)
  const counts = db
    .prepare(
      `SELECT count(*) total, sum(json_extract(json,'$.step.status')='completed') completed
       FROM runtime_messages WHERE session=? AND seq>? AND seq<=? AND json_extract(json,'$.role')='tool'`,
    )
    .get(s.id, last?.seq ?? first.seq, through)!
  return [
    '任务交接摘要（根据原会话摘录，请以工作区现状为准）',
    '最初目标：' + excerpt(String(first.text), 500),
    last && last.seq !== first.seq && '最近要求：' + excerpt(String(last.text), 800),
    ...recent
      .filter((m) => m.steeredInto && m.seq > Number(last?.seq ?? 0))
      .slice(0, 2)
      .reverse()
      .map((m) => '追加要求：' + excerpt(m.text, 300)),
    update &&
      (last && update.seq < Number(last.seq) ? '上一轮答复摘录：' : '最近进展摘录：') +
        excerpt(update.text, 1200),
    last &&
      Number(counts.total) > 0 &&
      `最近一轮有 ${counts.total} 个工具步骤，${counts.completed || 0} 个已完成。`,
    s.thinking
      ? '原任务仍在运行，可能继续修改工作区。'
      : recent[0]?.role === 'error' && '原任务中断或失败，已执行的操作可能已生效。',
    '先只读核对当前变更、已完成事项和剩余工作，不要重复执行或沿用旧授权。请给出下一步建议。',
  ]
    .filter(Boolean)
    .join('\n\n')
}
