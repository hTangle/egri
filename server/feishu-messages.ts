import { brand } from '../shared.ts'
import { rateLimited } from './feishu-outbox.ts'
import { Readable } from 'node:stream'
import type { ReadStream } from 'node:fs'
import type { Client } from '@larksuiteoapi/node-sdk'
import type { Channel } from '../shared.ts'
import type { Deliver } from './platforms.ts'
import { approvalCard, FeishuApprovals, type CardLayout } from './feishu-approvals.ts'
import { canFormatReply, feishuMarkdown, replyParts } from './feishu-markdown.ts'
import { REPLY_BODY_ELEMENT_ID } from './card-markdown.ts'
import { createStream, updateStream, type StreamApi } from './feishu-stream.ts'
import { reactToMessage, type FeishuReactions } from './feishu-reactions.ts'
import { CardEditRejected, failureNotices, type ReplyView } from './reply-progress.ts'

import { matchesFinalCard } from './feishu-quotes.ts'
type Messages = Pick<Client['im']['message'], 'create' | 'reply' | 'patch'> &
  Partial<Pick<Client['im']['message'], 'get'>>

function checkRate(code?: number) {
  if (rateLimited(code)) throw Object.assign(Error('飞书限流'), { code })
}

function richText(text: string, title?: string, markdown = false) {
  const content = [[{ tag: markdown ? 'md' : 'text', text }]]
  return { msg_type: 'post', content: JSON.stringify({ zh_cn: { title, content } }) }
}

function card(view: ReplyView, group?: boolean) {
  const { phase, seconds, answer } = view
  const draft = view.checkedDraft ?? (group ? undefined : view.draft)
  const working =
    phase === 'running' || phase === 'waiting' || phase === 'retrying' || phase === 'throttled'
  const [title, body] = {
    waiting: ['等待执行', '已收到，正在等待智能体开始处理。'],
    retrying: ['正在重试', '暂时无法连接模型服务，正在重试。'],
    throttled: ['模型服务限流', '正在等待模型服务重试，无需重复发送。'],
    running: [
      view.generated ? '正在生成答复' : '正在处理',
      view.generated
        ? draft
          ? draft + ' ▍'
          : '正在生成并核对答复 · 已生成 ' + view.generated + ' 字符'
        : seconds < 10
          ? '已收到你的消息，正在准备答复。'
          : '仍在处理，完成后会在这里更新答复。',
    ],
    done: ['已完成', answer],
    stopped: ['已停止', failureNotices.stopped],
    failed: ['处理失败', failureNotices.failed],
    format: ['未完成', failureNotices.format],
    toolProtocol: ['工具调用格式异常', failureNotices.toolProtocol],
    connection: ['连接失败', failureNotices.connection],
    timeout: ['处理超时', failureNotices.timeout],
    configuredIdle: ['长时间无进展', failureNotices.configuredIdle],
    assistantIdle: ['长时间无进展', failureNotices.assistantIdle],
    reviewIdle: ['评审无进展', failureNotices.reviewIdle],
    limited: ['模型服务限流', failureNotices.limited],
    image: ['图片读取失败', failureNotices.image],
  }[phase]
  const elapsed = seconds > 0 ? ' · ' + seconds + ' 秒' : ''
  // A progress card can be created before the first token. Use schema 2.0
  // from the start so the final edit supports headings and inline code.
  const message =
    (phase === 'done' || (phase === 'running' && draft)) && body && canFormatReply(body)
      ? { tag: 'markdown', element_id: REPLY_BODY_ELEMENT_ID, content: body }
      : { tag: 'div', element_id: REPLY_BODY_ELEMENT_ID, text: { tag: 'plain_text', content: body } }
  const hint = {
    tag: 'markdown',
    element_id: 'reply_hint',
    content: '发送 !status 查看状态，发送 !stop 停止处理',
    text_size: 'notation',
  }
  return JSON.stringify({
    schema: '2.0',
    config: { update_multi: true, streaming_mode: false },
    header: {
      template: working ? 'blue' : phase === 'done' ? 'green' : phase === 'stopped' ? 'grey' : 'red',
      title: { tag: 'plain_text', content: title + elapsed },
    },
    body: { elements: working && !group && !view.repository ? [message, hint] : [message] },
  })
}

export function feishuMessages(
  api: Messages,
  signal: AbortSignal,
  reactions?: FeishuReactions,
  images?: Pick<Client['im']['image'], 'create'>,
  kit?: StreamApi,
  appId?: string,
) {
  const cards = new FeishuApprovals(api, signal)
  // An ordinary quote may have root_id/parent_id without being a thread.
  // Only trust ID + chat pairs confirmed by this connection's direct outbox.
  const direct = new Map<string, string>()
  async function post(
    link: Channel,
    msg_type: 'text' | 'interactive' | 'post',
    content: string,
    uuid?: string,
  ) {
    signal.throwIfAborted()
    const data = { msg_type, content, ...(uuid ? { uuid } : {}) }
    const replyTo = link.thread || (link.group && link.quote)
    const result = replyTo
      ? await api.reply({
          path: { message_id: replyTo },
          data: { ...data, reply_in_thread: !!link.thread },
        })
      : await api.create({
          params: { receive_id_type: 'chat_id' },
          data: { ...data, receive_id: link.chat },
        })
    checkRate(result.code)
    if (result.code) throw new Error('飞书发送失败')
    if ((uuid && !result.data?.message_id) || (result.data?.chat_id && result.data.chat_id !== link.chat))
      throw Error('飞书未确认消息')
    const id = result.data?.message_id
    if (id && !link.thread && !link.group) {
      direct.set(id, link.chat)
      if (direct.size > 256) direct.delete(direct.keys().next().value!)
    }
    return id
  }
  const deliver: Deliver = async (link, text, uuid, reply) => {
    const id =
      reply?.markdown && canFormatReply(text)
        ? await post(link, 'post', richText(text, undefined, true).content, uuid)
        : await post(link, 'text', JSON.stringify({ text }), uuid)
    if (id && !link.group && !link.thread && !link.quote) reply?.onSent?.(id)
  }
  deliver.topic = {
    markdown: feishuMarkdown,
    async privateResult(chat, title, text, uuid) {
      const link = { platform: 'feishu' as const, chat }
      // Decide the format before sending. Never resend an unacknowledged post as text.
      let parts: string[]
      try {
        parts = feishuMarkdown(text)
      } catch {
        parts = []
      }
      if (parts.length === 1) {
        await post(link, 'post', richText(parts[0], title, true).content, uuid)
      } else {
        await post(link, 'text', JSON.stringify({ text: title + '\n' + text }), uuid)
      }
    },
    async privateCard(chat, notice) {
      signal.throwIfAborted()
      notice.signal.throwIfAborted()
      // Bind callbacks to the exact verified P2P chat. Never open a topic or
      // expose a command fallback that ordinary private chat cannot consume.
      const card = { ...notice, direct: true }
      const result = await api.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chat,
          msg_type: 'interactive',
          content: approvalCard(card),
          uuid: notice.request,
        },
      })
      signal.throwIfAborted()
      const m = result.data
      if (result.code || !m?.message_id || (m.chat_id && m.chat_id !== chat))
        throw Error('飞书未确认本人私聊卡片')
      cards.track({ chat }, m.message_id, card, 'standard')
    },
    async ownerReport(owner, text, uuid, excerpt) {
      signal.throwIfAborted()
      // Titles, configuration and activity records are never interpreted as
      // Markdown. Only an explicitly checked task excerpt can be formatted.
      const elements: object[] = [{ tag: 'div', text: { tag: 'plain_text', content: text } }]
      if (excerpt) {
        for (const part of replyParts(excerpt)) {
          elements.push(
            canFormatReply(part)
              ? { tag: 'markdown', content: part }
              : { tag: 'div', text: { tag: 'plain_text', content: part } },
          )
        }
      }
      const res = await api.create({
        params: { receive_id_type: 'open_id' },
        data: {
          receive_id: owner,
          uuid,
          msg_type: 'interactive',
          content: JSON.stringify({
            schema: '2.0',
            config: { enable_forward: false, update_multi: true },
            body: { elements },
          }),
        },
      })
      checkRate(res.code)
      if (res.code || !res.data?.message_id) throw Error('私密活动卡未确认')
    },
    async closeCard(id, result) {
      signal.throwIfAborted()
      const content = approvalCard(
        { request: '', label: brand.name + ' · 编程话题', tool: '工具请求' },
        result,
        'simple',
      )
      const res = await api.patch({ path: { message_id: id }, data: { content } })
      if (res.code) throw Error('审批卡更新未确认')
    },
    directQuote(event) {
      if (event.threadId || event.group) return false
      const ids = [event.root, event.parent].filter((id): id is string => !!id)
      return ids.length > 0 && ids.every((id) => direct.get(id) === event.chat)
    },
    async start(owner, heading, uuid, question) {
      signal.throwIfAborted()
      const result = await api.create({
        params: { receive_id_type: 'open_id' },
        data: { receive_id: owner, ...richText(heading, question), uuid },
      })
      checkRate(result.code)
      const m = result.data
      if (result.code || !m?.chat_id || !m.message_id) throw Error('飞书未确认私聊')
      return { chat: m.chat_id, root: m.message_id, threadId: m.thread_id || undefined }
    },
    async reply(to, text, title, approval, image, uuid) {
      signal.throwIfAborted()
      const sendReply = (data: { msg_type: string; content: string }) =>
        api.reply({
          path: { message_id: to.root },
          data: { ...data, reply_in_thread: true, ...(uuid ? { uuid } : {}) },
        })
      // Only fall back on a definite card rejection. A transport timeout may
      // have delivered the original and must not cause a second approval.
      let card: CardLayout | undefined
      let result
      if (image) {
        image.check()
        if (!images) throw Error('未开启飞书图片上传')
        // The SDK types file parts as fs.ReadStream. A named stream gives its multipart
        // encoder a filename and MIME type without writing the user's image to disk.
        const path = brand.name.toLowerCase() + (image.bytes[0] === 0xff ? '.jpg' : '.png')
        const file = Object.assign(Readable.from([image.bytes]), { path }) as ReadStream
        const resource = await images.create({ data: { image_type: 'message', image: file } })
        image.check()
        signal.throwIfAborted()
        if (!resource?.image_key) throw Error('飞书图片上传失败')
        result = await sendReply({
          msg_type: 'image',
          content: JSON.stringify({ image_key: resource.image_key }),
        })
        if (!result) throw Error('飞书未确认图片')
      } else if (approval) {
        for (const layout of ['standard', 'simple'] as const) {
          signal.throwIfAborted()
          if (approval.signal.aborted) return
          const content = approvalCard(approval, undefined, layout)
          const res = await sendReply({ msg_type: 'interactive', content }).catch((error) => {
            const rejection = error?.response?.data
            if (typeof rejection?.code !== 'number' || !rejection.code) throw error
            return { code: Number(rejection.code), msg: String(rejection.msg ?? ''), data: undefined }
          })
          if (!res.code) {
            card = layout
            result = res
            break
          }
          // Feishu errors may echo the tool arguments. Log numeric error codes only.
          const detail = /\bErrCode:\s*(\d{1,10})\b/.exec(res.msg ?? '')?.[1]
          console.warn(
            approval.question ? '飞书问题卡被拒' : '飞书审批卡被拒',
            layout,
            Number(res.code),
            detail ?? '',
          )
          if (res.code !== 230099) break
        }
        signal.throwIfAborted()
        if (!card && approval.signal.aborted) return
      }
      result ??= await sendReply(richText(text, title, !!title))
      checkRate(result.code)
      const m = result.data
      if (
        result.code ||
        !m?.message_id ||
        (m.chat_id && m.chat_id !== to.chat) ||
        (m.root_id && m.root_id !== to.root) ||
        (to.threadId && m.thread_id && m.thread_id !== to.threadId)
      )
        throw Error('飞书未确认话题回复')
      if (approval && card) cards.track(to, m.message_id, approval, card)
      return { messageId: m.message_id, threadId: m.thread_id || undefined }
    },
  }
  deliver.progress = (link, reactionStatus, receipt) => {
    let messageId = receipt?.cardId
    let stream = receipt?.stream
    // A retry can only edit the original ID, never create another message.
    const update = async (id: string, view: ReplyView) => {
      signal.throwIfAborted()
      if (view.stream || stream) {
        if (!kit || link.group || link.thread) throw Error('流式卡片连接已变化')
        if (view.stream) return updateStream(kit, view.stream, view)
        stream!.sequence++
        receipt?.saveStream?.(stream!)
        return updateStream(kit, stream!, view)
      }
      const result = await api.patch({
        path: { message_id: id },
        data: { content: card(view, link.group) },
      })
      checkRate(result.code)
      if (result.code) throw new CardEditRejected('飞书卡片未更新')
    }
    return {
      get stream() {
        return stream
      },
      get messageId() {
        return messageId
      },
      update,
      confirmed:
        appId && api.get && !link.group && !link.thread && !link.quote
          ? async (id, answer, seconds, streaming) => {
              signal.throwIfAborted()
              const result = await api.get!({
                path: { message_id: id },
                params: { card_msg_content_type: 'user_card_content' },
              })
              const m = result.data?.items?.[0]
              return (
                !result.code &&
                !!m &&
                !m.deleted &&
                m.chat_id === link.chat &&
                m.message_id === id &&
                !m.thread_id &&
                !m.root_id &&
                m.sender?.sender_type === 'app' &&
                m.sender.id_type === 'app_id' &&
                m.sender.id === appId &&
                m.msg_type === 'interactive' &&
                matchesFinalCard(m.body?.content ?? '', answer, seconds, streaming)
              )
            }
          : undefined,
      signal,
      react: reactions ? (id) => reactToMessage(reactions, signal, id, reactionStatus, receipt) : undefined,
      async render(view) {
        signal.throwIfAborted()
        if (messageId) return update(messageId, view)
        if (kit && !stream && !link.group && !link.thread && receipt?.saveStream && view.generated) {
          // Creation alone never posts to IM. Only this step can safely fall back.
          stream = await createStream(kit, view).catch(() => undefined)
          if (stream) receipt.saveStream(stream)
        }
        const content = stream
          ? JSON.stringify({ type: 'card', data: { card_id: stream.id } })
          : card(view, link.group)
        messageId = await post(link, 'interactive', content, receipt?.uuid)
        if (!messageId) throw new Error('飞书未返回卡片 ID')
        receipt?.save('cardId', messageId)
      },
    }
  }
  return Object.assign(deliver, {
    callbacks: { 'card.action.trigger': (event: unknown) => cards.click(event) },
  })
}
