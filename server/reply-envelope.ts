import { hasToolMarkup } from './tool-markup.ts'

// JSON.parse silently keeps the last occurrence of a duplicate key. Reject
// ambiguous objects, including escaped keys, before using either half.
export function parseEnvelope(raw: string): Record<string, unknown> | undefined {
  if (raw.length > 128000) return
  try {
    const text = raw.trim()
    const json =
      text.startsWith('```') && text.endsWith('```') ? text.slice(3, -3).replace(/^json/i, '').trim() : text
    if (!json.startsWith('{') || !json.endsWith('}')) return
    const data = JSON.parse(json)
    if (!data || typeof data !== 'object' || Array.isArray(data)) return
    const keys = (s: string) => s.replace(/"(?:[^"\\]|\\.)*"/g, '').split(':').length
    if (keys(json) !== keys(JSON.stringify(data))) return
    return data
  } catch {
    return
  }
}

// Inspect decoded text too. A code fence does not exempt its contents from
// privacy checks, and a URL query parameter is not a protocol field.
export function containsControl(text: string) {
  const value = text
    .replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .normalize('NFKC')
    .replace(/[\u200b-\u200f\ufeff`*]/gu, '')
  return (
    /(?:<|&lt;)\/?(?:think|tool|tool_call|function|system|developer)\b|\begri(?:Task|Privacy|_(?:memory|task|privacy|reply|participate|topics|sources))\b|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u202a-\u202e\u2066-\u2069]|\b(?:ou|oc|om)_[a-z0-9]{8,}/i.test(
      value,
    ) ||
    /(?<![?&])\b(?:memory|records|evidence|tool_use|tool_calls|reviewCheck|mergeCheck|skillNote|searchNote|doneRefs|pausedRefs)\b\s*["']?\s*[:=]|["'](?:answer|used|topics|participation|replyMode|citations|insufficient|discussion|references|egri_dispatch|egri_schedule)["']\s*:|\brole["']?\s*:\s*["']?(?:system|developer|tool)\b/i.test(
      value,
    ) ||
    /(?<![?&])\baction\b\s*["']?\s*[:=]\s*["']?(?:keep|forget|add|merge|update|review|conflict|write|reply|skip)\b/i.test(
      value,
    )
  )
}

export function unconfirmedReceipt(text: string) {
  return /已(?:经)?(?:为你|帮你)?(?:记住|遗忘|忘掉)|已(?:经)?(?:为你|帮你)保存|我已(?:经)?保存|(?:记忆|偏好).{0,8}已(?:经)?(?:为你|帮你)?(?:保存|更新|修改|删除|清除|写入)|已(?:经)?(?:为你|帮你)?(?:更新|修改|删除|清除|写入).{0,8}(?:记忆|偏好)|\b(?:I(?:'ve| have)? (?:remembered|forgotten)|saved to memory)\b/i.test(
    text,
  )
}

export function unconfirmedAction(text: string) {
  return /已(?:经)?(?:为你|帮你)?(?:开始|启动|创建|跟踪|登记|派发|暂停|恢复|完成|安排|提交|执行|设置|取消|修改|添加|删除|更新)|\b(?:tracked|started|paused|resumed|dispatched|scheduled|cancelled|canceled|created|executed)\b/i.test(
    text,
  )
}

// Recover only a complete display field. No auxiliary field on this path
// grants authority, chooses a recipient or supplies an input to another tool.
const auxiliary = new Set([
  'answer',
  'memory',
  'topics',
  'replyMode',
  'discussion',
  'citations',
  'insufficient',
  'doneRefs',
  'pausedRefs',
  'participation',
  'egriTask',
  'thread',
  'chat',
  'recipient',
])
const taskFields = new Set(['ref', 'title', 'acceptance', 'agent', 'project'])
export function displayField(row?: Record<string, unknown>) {
  if (!row || typeof row.answer !== 'string' || row.answer.length > 64000) return
  const task = Object.hasOwn(row, 'egriTask')
  if (
    !Object.keys(row).every(
      (k) => auxiliary.has(k) || (k === 'action' && row.action === 'reply') || (task && taskFields.has(k)),
    )
  )
    return
  const answer = row.answer.trim()
  if (!answer || containsControl(answer) || hasToolMarkup(answer) || unconfirmedReceipt(answer)) return
  // A mixed response cannot confirm that a task changed or started.
  if (task && unconfirmedAction(answer)) return
  return answer
}

// Only for text sinks with no permission to run model-supplied actions.
// A normal technical answer can include JSON examples. Never expose a broken
// protocol object as the raw fallback, even on a memory-disabled turn.
export function displayText(raw?: string) {
  if (!raw) return
  const body = raw.trim()
  const field = displayField(parseEnvelope(body))
  if (field) return field
  if (!body || containsControl(body) || hasToolMarkup(body)) return
  return body
}
