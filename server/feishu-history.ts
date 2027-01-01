import { assistantDefaults, groupHistoryLimits, type EffectiveLimits } from '../shared.ts'
import { excerpt as around, rankHistory } from './consultation-history.ts'
import { hideLocalPaths } from './assistant-paths.ts'
import { redactText } from './assistant-query.ts'
import { bounded } from './feishu-outbox.ts'
import { feishuContent } from './feishu-images.ts'
import type { Client } from '@larksuiteoapi/node-sdk'
import type { Source } from '../shared.ts'

type LinkedImage = { attachment?: { message: string; keys: string[] } }
export type GroupLine = LinkedImage & {
  speaker: string
  text: string
  sentAt?: string
  quoted?: true
  replyTo?: number
}
type SummaryWindow = {
  days: number
  limit: number
  onPartial?: () => void
}
type Excerpt = Pick<EffectiveLimits, 'groupChars' | 'groupLineChars'> & { askerSince?: number }
export type ReadGroup = (
  event: Source,
  signal: AbortSignal,
  proactive?: boolean,
  summary?: SummaryWindow,
  excerpt?: Excerpt,
) => Promise<GroupLine[]>

type Candidate = LinkedImage & {
  id: string
  parent?: string
  sender: string
  text: string
  sentAt?: string
}

// The API page is newest first. Reserve space for the cited message before
// taking recent discussion, then restore chronology and use local row numbers.
function selectDiscussion(
  items: Candidate[],
  event: Source,
  limit: number,
  expanded: boolean,
  excerpt: Excerpt,
): GroupLine[] {
  const anchor =
    items.find((item) => item.attachment) ?? items.find((item) => item.id === (event.parent || event.root))
  const chosen = new Map<string, string>()
  // Keep the original audience, quote, time and count boundaries. Rank only
  // messages inside them. Citation numbers are assigned in chronological order.
  const candidates = items.slice(0, limit)
  if (anchor && !candidates.includes(anchor)) candidates.splice(limit - 1, 1, anchor)
  const hits = rankHistory(
    candidates.map((item) => item.text),
    event.text,
  )
  const order = candidates.map((item, i) => ({ item, i, ...hits[i] }))
  const focused = !expanded && order.some((hit) => hit.score > 0)
  order.sort(
    (a, b) => Number(b.item === anchor) - Number(a.item === anchor) || b.score - a.score || a.i - b.i,
  )
  const related = new Set(
    order
      .filter((hit) => hit.score > 0 || hit.item === anchor)
      .flatMap(({ item }) => [item.id, item.parent].filter(Boolean)),
  )
  const selected = order.filter(
    ({ item, i, score }) =>
      !focused ||
      score > 0 ||
      i < 4 ||
      item === anchor ||
      related.has(item.id) ||
      (!!item.parent && related.has(item.parent)),
  )
  let budget = excerpt.groupChars
  for (const { item, position } of selected) {
    if (chosen.size >= limit || budget <= 0) break
    if (chosen.has(item.id)) continue
    // Reserve room for early decisions even when the newest page is verbose.
    const remaining = expanded ? selected.length - chosen.size - 1 : 0
    const reserve = Math.min(100, Math.floor(budget / (remaining + 1)))
    const size = Math.min(excerpt.groupLineChars, budget - remaining * reserve)
    const text = around(item.text, size, position)
    chosen.set(item.id, text)
    budget -= text.length
  }
  const rows = items.filter((item) => chosen.has(item.id)).reverse()
  const speakers = new Map<string, string>()
  const positions = new Map<string, number>()
  return rows.map(({ id, parent, sender, attachment, sentAt }, i) => {
    if (!speakers.has(sender))
      speakers.set(sender, sender === event.sender ? '提问者' : '成员' + (speakers.size + 1))
    const line: GroupLine = { speaker: speakers.get(sender)!, text: chosen.get(id)! }
    if (sentAt) line.sentAt = sentAt
    if (attachment) line.attachment = attachment
    if (id === event.parent) line.quoted = true
    const target = parent && positions.get(parent)
    if (target) line.replyTo = target
    positions.set(id, i + 1)
    return line
  })
}

// A cursor lives for one question only. Ordinary and proactive reads keep their
// single-page scope. Only an explicitly requested summary can page backwards.
export function feishuHistory(
  api: Pick<Client['im']['message'], 'list'>,
  connection: AbortSignal,
): ReadGroup {
  return async (event, job, proactive = false, summary, excerpt = assistantDefaults) => {
    if (event.platform !== 'feishu' || !event.group || (!event.mention && !proactive) || !event.chat)
      throw Error('范围无效')
    const until = Math.min(event.created || Date.now(), Date.now())
    const window = event.mention && !proactive ? summary : undefined
    const days = Math.min(window?.days ?? 1, groupHistoryLimits.days)
    const limit = Math.min(window?.limit ?? 30, groupHistoryLimits.messages)
    const since = Math.max(until - days * 86400000, excerpt.askerSince ?? 0)
    if (since > until) return []
    const thread = event.threadId
    const signal = AbortSignal.any([connection, job])
    signal.throwIfAborted()
    const params = {
      container_id_type: thread ? 'thread' : 'chat',
      container_id: thread || event.chat,
      sort_type: 'ByCreateTimeDesc' as const,
      page_size: 50,
      ...(!thread
        ? { start_time: String(Math.floor(since / 1000)), end_time: String(Math.ceil(until / 1000)) }
        : {}),
    }
    const seen = new Set([event.id])
    const candidates: Candidate[] = []
    let canLink = event.mention && !event.imageKeys?.length
    const asksAboutImage = /图片|截图|照片|张图|看图|图中|这图|上图|图里|screenshot|image|photo/i.test(
      event.text,
    )
    const visited = new Set<string>()
    let page: string | undefined
    let pages = 0
    let available = true

    async function collect(target: number) {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(10000)])
      while (available && candidates.length < target) {
        deadline.throwIfAborted()
        const response = await bounded(
          api.list({ params: { ...params, ...(page ? { page_token: page } : {}) } }),
          deadline,
          6000,
        )
        deadline.throwIfAborted()
        if (response.code || !response.data?.items) throw Error('无法读取飞书历史')
        const { items, has_more, page_token } = response.data
        pages++
        available = !!window && pages < 6 && !!has_more && !!page_token && !visited.has(page_token)
        if (page_token) visited.add(page_token)
        page = page_token
        for (const item of items.slice(0, params.page_size)) {
          if (window && candidates.length >= target && !event.parent && !event.root) break
          const time = Number(item.create_time)
          if (time > 0 && time < since && item.chat_id === event.chat) available = false
          if (
            !item.message_id ||
            seen.has(item.message_id) ||
            item.chat_id !== event.chat ||
            item.deleted ||
            !item.msg_type ||
            item.sender?.sender_type !== 'user' ||
            !item.sender.id ||
            (excerpt.askerSince !== undefined && item.sender.id !== event.sender) ||
            !Number.isFinite(time) ||
            time < since ||
            time > until
          )
            continue
          if (thread) {
            if (item.thread_id !== thread && !(item.message_id === event.root && !item.thread_id)) continue
            if (event.root && item.root_id && item.root_id !== event.root) continue
          } else if (event.root) {
            if (item.message_id !== event.root && item.root_id !== event.root) continue
          } else if (event.parent) {
            // Without a verified root, a quote does not authorize unrelated chat context.
            if (item.message_id !== event.parent) continue
          } else if (
            (item.root_id && item.root_id !== item.message_id) ||
            (excerpt.askerSince !== undefined && item.thread_id)
          )
            continue
          const parsed = feishuContent(item.msg_type, item.body?.content || '')
          if (!parsed) continue
          let text = parsed.text.trim()
          const linked =
            canLink &&
            until - time <= 86400000 &&
            parsed.keys.length > 0 &&
            (event.parent
              ? item.message_id === event.parent
              : asksAboutImage && item.sender.id === event.sender && until - time <= 5 * 60000)
          if (linked && !text) text = '[图片]'
          for (const mention of item.mentions ?? [])
            if (mention.key) text = text.replaceAll(mention.key, '@成员')
          if (!text || /^(?:@成员\s*)*!/.test(text)) continue
          seen.add(item.message_id)
          const row: Candidate = {
            id: item.message_id,
            parent: item.parent_id,
            sender: item.sender.id,
            text: hideLocalPaths(redactText(text)),
          }
          if (window) row.sentAt = new Date(time).toISOString()
          if (linked) {
            canLink = false
            row.attachment = { message: item.message_id, keys: parsed.keys }
          }
          candidates.push(row)
        }
        if (event.parent && !event.root && !thread && seen.has(event.parent)) available = false
      }
      return selectDiscussion(candidates, event, target, !!window, excerpt)
    }

    try {
      return await collect(limit)
    } catch (error) {
      signal.throwIfAborted()
      if (!window?.onPartial || !candidates.length) throw error
      window.onPartial()
      return selectDiscussion(candidates, event, limit, true, excerpt)
    }
  }
}
