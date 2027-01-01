import { privateQuote, type ReadQuote } from './feishu-quotes.ts'
import { feishuImages, feishuContent, type ReadImages } from './feishu-images.ts'
import { picturePrompt } from '../shared.ts'
import type { Channel, Source, Platform } from '../shared.ts'
import type { ProgressPort, ProgressReceipt } from './reply-progress.ts'
import { privateHistory, type ReadPrivate } from './feishu-inbox.ts'
import { feishuHistory, type ReadGroup } from './feishu-history.ts'
import type { ApprovalNotice, ApprovalResult } from './feishu-approvals.ts'
import { feishuMessages } from './feishu-messages.ts'

export type TopicAddress = { chat: string; root: string; threadId?: string; replyIds?: string[] }
export type TopicPort = {
  privateCard?: (chat: string, notice: ApprovalNotice) => Promise<void>
  privateResult?: (chat: string, title: string, text: string, uuid: string) => Promise<void>
  ownerReport?: (owner: string, text: string, uuid?: string, excerpt?: string) => Promise<void>
  start(owner: string, heading: string, uuid: string, question?: string): Promise<TopicAddress>
  markdown?: (text: string) => string[]
  reply(
    to: TopicAddress,
    text: string,
    title?: string,
    approval?: ApprovalNotice,
    image?: { bytes: Buffer; check: () => void },
    uuid?: string,
  ): Promise<{ messageId: string; threadId?: string } | undefined>
  closeCard?: (id: string, result: ApprovalResult) => Promise<void>
  directQuote?: (event: Source) => boolean
}

export type Deliver = {
  topic?: TopicPort
  (
    link: Channel,
    text: string,
    uuid?: string,
    reply?: { markdown: true; onSent?: (id: string) => void },
  ): Promise<void>
  readGroup?: ReadGroup
  readPrivate?: ReadPrivate
  readQuote?: ReadQuote
  readImages?: ReadImages
  progress?: (
    link: Channel,
    reactionStatus?: (ok: boolean) => void,
    receipt?: ProgressReceipt,
  ) => ProgressPort
}
type Consume = (e: Source) => void
type State = (s: 'online' | 'connecting' | 'error') => void

export type Credentials = { identity: string; secret: string }
export type Connector = (
  platform: Platform,
  credentials: Credentials,
  consume: Consume,
  status: State,
  signal: AbortSignal,
) => Promise<Deliver>

// SDK diagnostics can include request data. Only expose connection state to Egri.
const noop = () => {}
const silent = { debug: noop, info: noop, warn: noop, error: noop, trace: noop }
export const openPlatform: Connector = (p, { identity, secret }, consume, status, signal) => {
  if (p !== 'feishu') throw new Error('仅支持飞书接入')
  return feishu(identity, secret, consume, status, signal)
}

type LarkEvent = {
  sender: { sender_id?: { open_id?: string }; sender_type?: string }
  message: {
    message_id: string
    root_id?: string
    parent_id?: string
    thread_id?: string
    create_time?: string
    chat_id: string
    chat_type: string
    message_type: string
    content: string
    mentions?: { key: string; id: { open_id?: string } }[]
  }
}
export function fromFeishu(e: LarkEvent, self: string): Source | undefined {
  const { message: m, sender } = e
  if (sender.sender_type !== 'user' || !sender.sender_id?.open_id) return
  const parsed = feishuContent(m.message_type, m.content)
  if (!parsed) return
  let body = parsed.text
  const mentions = m.mentions?.filter((a) => a.id.open_id === self) ?? []
  for (const a of mentions) body = body.replaceAll(a.key, '')
  const mention = !!mentions.length || parsed.addressed.includes(self)
  if (parsed.keys.length && body.trim().startsWith('!')) body = '请分析图片。\n' + body
  if (!body.trim() && parsed.keys.length) body = picturePrompt
  return {
    platform: 'feishu',
    id: m.message_id,
    sender: sender.sender_id.open_id,
    chat: m.chat_id,
    group: m.chat_type !== 'p2p',
    mention,
    ...(parsed.keys.length ? { imageKeys: parsed.keys } : {}),
    ...((m.mentions?.length || parsed.addressed.length) && !mention ? { addressed: true } : {}),
    root: m.root_id || undefined,
    parent: m.parent_id || undefined,
    threadId: m.thread_id || undefined,
    created: Number(m.create_time) || undefined,
    text: body.trim() || (m.chat_type !== 'p2p' && mention ? '!help' : ''),
  }
}
async function feishu(
  appId: string,
  appSecret: string,
  consume: Consume,
  status: State,
  signal: AbortSignal,
): Promise<Deliver> {
  const lark = await import('@larksuiteoapi/node-sdk')
  signal.throwIfAborted()
  const config = { appId, appSecret, logger: silent, loggerLevel: lark.LoggerLevel.fatal }
  const api = new lark.Client(config)
  const info = await api.request<{ bot: { open_id: string } }>({
    method: 'GET',
    url: '/open-apis/bot/v3/info',
  })
  if (!info.bot?.open_id) throw new Error()
  signal.throwIfAborted()
  const ws = new lark.WSClient({
    ...config,
    onReady: () => status('online'),
    onError: () => status('error'),
    onReconnecting: () => status('connecting'),
    onReconnected: () => status('online'),
  })
  signal.addEventListener('abort', () => ws.close({ force: true }), { once: true })
  const send = feishuMessages(
    api.im.message,
    signal,
    api.im.messageReaction,
    api.im.image,
    api.cardkit.v1,
    appId,
  )
  await ws.start({
    eventDispatcher: new lark.EventDispatcher({ logger: silent }).register({
      ...send.callbacks,
      'im.message.receive_v1': async (e) => {
        const message = fromFeishu(e, info.bot.open_id)
        if (message) consume(message)
      },
    }),
  })
  send.readImages = feishuImages(api.im.messageResource, signal)
  send.readQuote = privateQuote(api.im.message, appId, signal)
  send.readPrivate = privateHistory(api.im.message, signal)
  send.readGroup = feishuHistory(api.im.message, signal)
  return send
}
