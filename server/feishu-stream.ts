import type { Client } from '@larksuiteoapi/node-sdk'
import { randomUUID } from 'node:crypto'
import {
  buildStreamingCardData,
  buildStreamContentPayload,
  compactCardSummary,
  STREAM_BODY_ELEMENT_ID,
} from './card-markdown.ts'
import { canFormatReply } from './feishu-markdown.ts'
import { failureNotices, type ReplyView } from './reply-progress.ts'
import { rateLimited } from './feishu-outbox.ts'

type Kit = Client['cardkit']['v1']
export type StreamApi = {
  card: Pick<Kit['card'], 'create' | 'update'>
  cardElement: Pick<Kit['cardElement'], 'content'>
}
export type StreamCard = { id: string; sequence: number }
export const working = (v: ReplyView) => ['running', 'waiting', 'throttled', 'retrying'].includes(v.phase)
function content(v: ReplyView) {
  if (v.phase === 'done') return v.answer || '已完成'
  if (v.phase === 'throttled') return '模型服务限流，等待重试。'
  if (v.phase === 'retrying') return '正在重新连接模型。'
  if (v.phase === 'waiting' || v.phase === 'running') {
    if (v.draft && canFormatReply(v.draft, true)) return v.draft
    return v.generated ? '正在生成并核对答复 · 已生成 ' + v.generated + ' 字符' : '正在处理…'
  }
  return failureNotices[v.phase]
}

export async function createStream(api: StreamApi, view: ReplyView) {
  const res = await api.card.create({ data: buildStreamingCardData(content(view), '正在生成答复') })
  if (!res.code && res.data?.card_id) return { id: res.data.card_id, sequence: 0 }
}

export async function updateStream(api: StreamApi, card: StreamCard, view: ReplyView) {
  const path = { card_id: card.id }
  const text = content(view)
  const { sequence } = card
  const uuid = randomUUID()
  const result = working(view)
    ? await api.cardElement.content({
        path: { ...path, element_id: STREAM_BODY_ELEMENT_ID },
        data: buildStreamContentPayload(text, sequence, uuid),
      })
    : await api.card.update({
        path,
        data: {
          sequence,
          uuid,
          card: {
            type: 'card_json',
            data: JSON.stringify({
              schema: '2.0',
              config: {
                streaming_mode: false,
                update_multi: true,
                summary: { content: compactCardSummary(text) },
              },
              header: {
                title: {
                  tag: 'plain_text',
                  content: (view.phase === 'done' ? '已完成' : '未完成') + ' · ' + view.seconds + ' 秒',
                },
                template: view.phase === 'done' ? 'green' : 'red',
              },
              body: {
                elements: [
                  canFormatReply(text, true)
                    ? { tag: 'markdown', content: text, element_id: STREAM_BODY_ELEMENT_ID }
                    : { tag: 'div', text: { tag: 'plain_text', content: text } },
                ],
              },
            }),
          },
        },
      })
  if (rateLimited(result.code)) throw Object.assign(Error('飞书限流'), { code: result.code })
  if (result.code) throw Error('飞书流式卡片更新失败')
}
