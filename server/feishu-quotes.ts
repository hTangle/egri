import type { Client } from '@larksuiteoapi/node-sdk'
import type { Message, Source } from '../shared.ts'
import { bounded } from './feishu-outbox.ts'
import { feishuContent } from './feishu-images.ts'
import type { Store } from './store.ts'
import { REPLY_BODY_ELEMENT_ID, STREAM_BODY_ELEMENT_ID } from './card-markdown.ts'

export type ReadQuote = (
  event: Source,
  id: string,
) => Promise<
  | {
      role: 'user' | 'assistant'
      text: string
      created: number
    }
  | undefined
>

// A completed card must match both the final title and its only body element.
// No partial draft, extra actions or text from another message may count.
function finalCardBody(raw: string, expected?: { seconds: number; stream: boolean }): string | undefined {
  try {
    const card = JSON.parse(raw)
    const title = card.header?.title?.content ?? card.title
    const v2 = card.schema === '2.0'
    const items = v2 ? card.body?.elements : card.elements?.flat()
    if (!Array.isArray(items) || items.length !== 1) return
    const el = items[0]
    // Both delivery paths now use 2.0. Older CardKit plain-text fallbacks
    // had no element ID, and legacy ordinary replies used schema 1.0.
    const stream =
      v2 && (el.element_id === STREAM_BODY_ELEMENT_ID || (el.tag === 'div' && el.element_id === undefined))
    if (v2 && !stream && el.element_id !== REPLY_BODY_ELEMENT_ID) return
    if (expected) {
      const { seconds } = expected
      if (
        stream !== expected.stream ||
        title !== '已完成' + (seconds > 0 || stream ? ' · ' + seconds + ' 秒' : '')
      )
        return
    } else if (typeof title !== 'string' || !/^已完成(?: · \d+ 秒)?$/.test(title)) return
    if (v2 && card.config?.streaming_mode !== false) return
    if (el.tag === 'markdown' && typeof el.content === 'string') return el.content
    if (!v2 && el.tag === 'text' && typeof el.text === 'string') return el.text
    if (el.tag === 'div' && el.text?.tag === 'plain_text' && typeof el.text.content === 'string')
      return el.text.content
  } catch {
    return
  }
}

export function matchesFinalCard(raw: string, answer: string, seconds: number, stream: boolean) {
  return finalCardBody(raw, { seconds, stream }) === answer
}

// Legacy direct replies have no saved Feishu ID. Check the referenced message
// against this app, this private chat and the corresponding saved turn. Never
// forward the reference body to the assistant or use it to authorize tools.
export function privateQuote(
  api: Pick<Client['im']['message'], 'get'>,
  app: string,
  signal: AbortSignal,
): ReadQuote {
  return async (event, id) => {
    if (event.group || event.threadId || !id || (id !== event.root && id !== event.parent)) return
    const result = await bounded(
      api.get({ path: { message_id: id }, params: { card_msg_content_type: 'user_card_content' } }),
      signal,
      6000,
    )
    if (result.code) throw Error('无法查验引用消息')
    const m = result.data?.items?.[0]
    const created = Number(m?.create_time)
    if (
      !m ||
      m.deleted ||
      m.message_id !== id ||
      m.chat_id !== event.chat ||
      m.thread_id ||
      (m.root_id && m.root_id !== event.root) ||
      !(created > 0) ||
      !Number.isFinite(created)
    )
      return
    const sender = m.sender
    const user =
      sender?.sender_type === 'user' && sender.id_type === 'open_id' && sender.id === event.sender
    if (!user && !(sender?.sender_type === 'app' && sender.id_type === 'app_id' && sender.id === app))
      return
    const raw = m.body?.content ?? ''
    let text: string | undefined
    if (!user && m.msg_type === 'interactive') {
      text = finalCardBody(raw)?.trim()
    } else if (!user && m.msg_type === 'post') {
      // No topic roots, titled dispatch reports or composite messages.
      try {
        const data = JSON.parse(raw)
        const post = data.zh_cn ?? data
        const rows = post.content
        if (
          post.title ||
          !Array.isArray(rows) ||
          rows.length !== 1 ||
          !Array.isArray(rows[0]) ||
          rows[0].length !== 1
        )
          return
        const cell = rows[0][0]
        if (cell?.tag === 'md' && typeof cell.text === 'string') text = cell.text.trim()
      } catch {
        return
      }
    } else if (user || m.msg_type === 'text') {
      text = feishuContent(m.msg_type ?? '', raw)?.text.trim()
    }
    if (text && !text.startsWith('!')) return { role: user ? 'user' : 'assistant', text, created }
  }
}

export function matchesSavedQuote(store: Store, session: string, quote: Awaited<ReturnType<ReadQuote>>) {
  if (!quote) return false
  const { role, text, created } = quote
  const matches = store.db
    .prepare(
      `SELECT json FROM messages WHERE session=?
    AND json_extract(json,'$.role')=? AND json_extract(json,'$.time') BETWEEN ? AND ?
    AND trim(json_extract(json,'$.body'))=? LIMIT 2`,
    )
    .all(session, role, created - 150000, created + 600000, text)
  return matches.some(({ json }) => {
    const m: Message = JSON.parse(String(json))
    return (
      !m.mrReview &&
      !m.draft &&
      (role === 'user'
        ? m.source === 'feishu'
        : m.delivery?.platform === 'feishu' && m.delivery.state === 'sent')
    )
  })
}
