import { bounded, type Cursor } from '../feishu-outbox.ts'
import { randomUUID } from 'node:crypto'
import { brand, isAcpPlugin, remoteAgents } from '../../shared.ts'
import type { Platform, RemoteSession, Source } from '../../shared.ts'
import type { ApprovalNotice } from '../feishu-approvals.ts'
import type { TopicAddress, TopicPort } from '../platforms.ts'
import { Records, type Store } from '../store.ts'
import { redactChat } from './chat-redaction.ts'
import { canFormatReply } from '../feishu-markdown.ts'

export type TopicRole = 'user' | 'agent' | 'continuation'

export function plainTopicText(text: string, role?: TopicRole, markdown = false) {
  const labels = { user: '我', agent: '助手', continuation: '助手（续）' }
  if (!role) return text
  // A prefix on the first line would turn a heading, fence or list into prose.
  const separate = markdown && (text.includes('\n') || text.length > 3000 || canFormatReply(text))
  return labels[role] + (separate ? '\n\n' : ' · ') + text
}

function isPlainQuestion(text: string) {
  return !/^(?:[-+] |\d+[.)] |https?:\/\/)/i.test(text) && /^[^\r\n`*_[\]<>~#|]{1,54}$/u.test(text)
}

// One address per platform and Egri session. No prompts or unredacted project paths here.
export type Topic = {
  id: string
  platform: Platform
  sender: string
  session: string
  agent: string
  uuid: string
  activation?: string
  enabled: boolean
  since: number
  accessRevision?: string
  fullSince?: number
  address?: TopicAddress
  failed?: boolean
  unconfirmed?: true
  includedId?: string
  recent: number[]
}

function ownsMessage(address: TopicAddress, id?: string) {
  return !!id && (id === address.root || !!address.replyIds?.includes(id))
}

// Even a partial reference to a second topic makes a reply ambiguous.
export function referencesTopic(topic: Topic, e: Source) {
  const a = topic.address
  if (!a || e.group || e.platform !== topic.platform || e.chat !== a.chat || e.sender !== topic.sender)
    return false
  return ownsMessage(a, e.root) || ownsMessage(a, e.parent) || (!!e.threadId && e.threadId === a.threadId)
}

export function matchesTopic(topic: Topic, e: Source) {
  const a = topic.address
  if (!a || !referencesTopic(topic, e)) return false
  if (e.root && !ownsMessage(a, e.root)) return false
  if (e.threadId && a.threadId && e.threadId !== a.threadId) return false
  return true
}

export class Topics {
  rows: Records<Topic>
  private starting = new Map<string, Promise<TopicAddress>>()
  constructor(store: Store) {
    this.rows = new Records(store.db, 'runtime_private_topics')
  }
  enable(platform: Platform, sender: string, session: RemoteSession) {
    if (isAcpPlugin(session.agent)) throw Error('ACP 插件仅支持网页开发会话')
    const id = platform + ':' + session.id
    const prior = this.rows.get(id)
    const reuse = prior?.sender === sender ? prior : undefined
    return this.rows.put({
      id,
      platform,
      sender,
      session: session.id,
      agent: remoteAgents[session.agent],
      uuid: reuse?.uuid ?? randomUUID(),
      activation: randomUUID(),
      address: reuse?.address,
      enabled: true,
      since: Date.now(),
      accessRevision: randomUUID(),
      recent: [],
    })
  }
  // A root request from the previous activation can finish after this one starts.
  save(topic: Topic) {
    const current = this.rows.get(topic.id)
    if (current?.uuid !== topic.uuid) return
    topic.address ??= current.address
    this.rows.put(topic)
  }
  permission(topic: Topic, full: boolean) {
    topic.accessRevision = randomUUID()
    topic.fullSince = full ? Date.now() : undefined
    this.save(topic)
  }
  disable(topic: Topic) {
    this.save({ ...topic, enabled: false, recent: [], fullSince: undefined })
  }
  revoke(platform: Platform) {
    for (const row of this.rows.all()) if (row.platform === platform) this.rows.delete(row.id)
  }
  // Re-enabling while a root is still being created must never start a second DM.
  private async root(topic: Topic, port: TopicPort, preview?: string, cursor?: Cursor) {
    if (!topic.address) {
      const persisted = this.rows.get(topic.id)
      if (persisted?.uuid === topic.uuid) topic.address = persisted.address
    }
    if (topic.address) return { to: topic.address, included: !!cursor && topic.includedId === cursor.id }
    let included = false
    let opening = this.starting.get(topic.uuid)
    if (!opening) {
      const id = '#' + topic.session.slice(0, 8)
      // Only the caller opening this root can consume its own short question.
      // A concurrent reactivation awaiting the same request must send its new message.
      const question =
        port.markdown && !topic.failed && preview && isPlainQuestion(preview) ? preview : undefined
      included = !!question
      const heading = port.markdown
        ? topic.agent + ' · 开发会话 ' + id
        : [brand.name, topic.agent, preview?.split('\n')[0].trim().slice(0, 54), id]
            .filter(Boolean)
            .join(' · ')
      opening = bounded(port.start(topic.sender, heading, topic.uuid, question), cursor?.signal)
        .then((address) => {
          const latest = this.rows.get(topic.id)
          if (included && cursor) topic.includedId = cursor.id
          if (latest?.uuid === topic.uuid)
            this.rows.put({ ...latest, address, includedId: topic.includedId })
          return address
        })
        .finally(() => this.starting.delete(topic.uuid))
      this.starting.set(topic.uuid, opening)
    }
    topic.address = await opening
    return { to: topic.address, included }
  }
  async send(
    topic: Topic,
    port: TopicPort,
    text: string,
    check: () => void,
    role?: TopicRole,
    approval?: ApprovalNotice,
    pictures?: Array<() => { bytes: Buffer; check: () => void }>,
    cursor?: Cursor,
  ) {
    const body = redactChat(text)
    const changed = body !== text
    if (changed && approval) throw Error('审批内容必须完整显示')
    const { to, included } = await this.root(
      topic,
      port,
      !changed && role === 'user' ? body : undefined,
      cursor,
    )
    if (included && !pictures?.length) return
    const rich = role && port.markdown
    const parts = rich
      ? (cursor?.plan?.(() => rich(body)) ?? rich(body))
      : (plainTopicText(body, role).match(/[\s\S]{1,3000}/gu) ?? [])
    const label = role === 'user' ? '我' : topic.agent + (role === 'continuation' ? '（续）' : '')
    const messages = included ? [] : parts
    const images = role === 'user' && !changed ? (pictures ?? []) : []
    for (let i = cursor?.part ?? 0; i < messages.length + images.length; i++) {
      const part = messages[i]
      const picture = images[i - messages.length]
      check()
      const title = rich
        ? label + (parts.length > 1 ? ' · ' + (i + 1) + '/' + parts.length : '')
        : undefined
      if (approval?.signal.aborted) return
      const uuid = cursor?.uuid(i)
      const request = picture
        ? port.reply(to, '', undefined, undefined, picture(), uuid)
        : port.reply(to, part, title, approval, undefined, uuid)
      const sent = cursor ? await bounded(request, cursor.signal) : await request
      if (cursor) cursor.confirm(i)
      else check()
      if (sent) {
        to.threadId ??= sent.threadId
        // A quoted reply may carry only parent_id. Keep IDs, never message bodies.
        to.replyIds = [...(to.replyIds ?? []), sent.messageId].slice(-64)
        this.save(topic)
      }
    }
  }
}
