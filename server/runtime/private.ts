import type { FeishuDecision } from './approval-audit.ts'
import { TopicCards } from './topic-cards.ts'
import { z } from 'zod'
import { imageDownloadTimeout } from '../feishu-images.ts'
import { nativeChannelPermission, nativePermissions, platforms } from '../../shared.ts'
import { ensure, Problem } from '../hub.ts'
import type { Hub } from '../hub.ts'
import type { TurnReaction } from '../reply-progress.ts'
import { Records } from '../store.ts'
import type {
  Platform,
  RemoteApproval,
  RemoteMessage,
  RemoteSession,
  Source,
  QuestionAnswer,
} from '../../shared.ts'
import type { ApprovalNotice, ApprovalResult } from '../feishu-approvals.ts'
import { questionText, shareableQuestions, textAnswers } from '../feishu-questions.ts'
import type { PendingPost, Cursor } from '../feishu-outbox.ts'
import { shareableApproval } from './steps.ts'
import { redactChat, hiddenContent } from './chat-redaction.ts'
import { nativeOwner } from './http.ts'
import { PrivateSchedules } from './private-schedules.ts'
import { PrivateDispatches } from './private-dispatch.ts'
import {
  Topics,
  matchesTopic,
  referencesTopic,
  plainTopicText,
  type Topic,
  type TopicRole,
} from './topics.ts'
import type { Runtime } from './manager.ts'

type DeliveryOptions = {
  approval?: RemoteApproval
  role?: TopicRole
  imageIds?: string[]
  imageTopic?: string
}
type Link = { id: Platform; chat: string; sender: string; session: string }
type Active = Link & {
  topic?: Topic
  priorApprovals?: Set<string>
  prefixes?: Map<string, string>
  delivery?: Promise<void>
  retrying?: boolean
  cancel: () => void
  notified: Set<string>
  cards: Map<string, AbortController>
  queued: Map<string, TurnReaction>
  turn?: { reactions: TurnReaction[]; delivered?: boolean }
}

function canApprove(a: RemoteApproval) {
  return !a.interactive && shareableApproval(a.tool, a.args)
}
function approvalText(a: RemoteApproval) {
  if (!canApprove(a)) return '工具审批需要在工作台核对完整请求。拒绝可发送 !reject ' + a.id
  return ['工具审批 · ' + a.tool, a.args, '仅允许这一次 !approve ' + a.id, '拒绝 !reject ' + a.id].join(
    '\n',
  )
}

// The channel owns the binding. A running CLI can update its session without
// restoring a link that was removed while that turn was in flight.
export class PrivateEgri {
  readonly botSchedules: PrivateSchedules
  readonly dispatches: PrivateDispatches
  private hub: Hub
  readonly runtime: Runtime
  private saved: Records<Link>
  private active = new Map<string, Active>()
  private topics: Topics
  private topicCards: TopicCards
  constructor(hub: Hub, runtime: Runtime) {
    this.botSchedules = new PrivateSchedules(hub, runtime.schedules)
    this.hub = hub
    this.runtime = runtime
    this.topics = new Topics(hub.store)
    this.topicCards = new TopicCards(hub)
    this.dispatches = new PrivateDispatches(hub, runtime, this.topicCards, this.botSchedules)
    this.saved = new Records(hub.store.db, 'runtime_private_links')
    const visible = new Set(
      runtime
        .index()
        .sessions.filter((s) => s.active && !s.plugin)
        .map((s) => s.id),
    )
    for (const l of this.saved.all()) {
      if (!platforms.includes(l.id)) continue
      if (this.authorized(l) && visible.has(l.session)) this.watch(l)
      else {
        this.saved.delete(l.id)
        this.runtime.channelChanged(l.session, l.id)
      }
    }
    for (const topic of this.topics.rows.all()) {
      if (!platforms.includes(topic.platform)) continue
      if (!topic.activation) {
        topic.activation = topic.uuid
        this.topics.save(topic)
      }
      const link = {
        id: topic.platform,
        sender: topic.sender,
        chat: topic.address?.chat ?? '',
        session: topic.session,
      }
      if (!this.authorized(link)) this.topics.rows.delete(topic.id)
      else if (topic.enabled && visible.has(topic.session)) this.watch(link, topic)
      else if (topic.enabled) this.topics.disable(topic)
      else continue
      if (!this.active.has(topic.id)) this.runtime.channelChanged(topic.session, topic.platform)
    }
  }
  // Stop callbacks before the store closes, keeping persisted switches for the next launch.
  close() {
    this.dispatches.close()
    for (const l of this.active.values()) {
      l.cancel()
      for (const card of l.cards.values()) card.abort('closed')
      l.turn?.reactions.forEach((r) => r.settle())
      for (const reaction of l.queued.values()) reaction.settle()
    }
    this.active.clear()
  }
  private authorized(l: Pick<Link, 'id' | 'sender'>) {
    const u = this.hub.store.accounts.get('admin')
    return u && nativeOwner(u) && !!l.sender && u.ids[l.id] === l.sender
  }
  private current(l: Active) {
    return this.active.get(l.topic?.id ?? l.id) === l && !!this.authorized(l)
  }
  bound(id: string, platform: Platform) {
    const l = this.active.get(platform + ':' + id) ?? this.active.get(platform)
    return !!l && l.session === id && this.current(l)
  }
  links(id: string) {
    return platforms.filter((p) => this.active.has(p + ':' + id) || this.active.get(p)?.session === id)
  }
  feishuAccess(id: string) {
    const l = this.active.get('feishu:' + id)
    if (!l?.topic || !this.current(l)) return
    return { revision: l.topic.accessRevision ?? l.topic.uuid, full: !!l.topic.fullSince }
  }
  setAccess(id: string, revision: string, full: boolean) {
    const l = this.active.get('feishu:' + id)
    ensure(l?.topic && this.feishuAccess(id)?.revision === revision, '飞书话题已变化，请刷新后重试', 409)
    if (full) ensure(this.hub.topicPort?.('feishu'), '请先连接飞书', 409)
    this.topics.permission(l.topic, full)
  }
  resetAccess(id: string) {
    const l = this.active.get('feishu:' + id)
    if (l?.topic) this.topics.permission(l.topic, false)
  }
  permission(id: string, permission: string, platform: Platform) {
    return nativeChannelPermission(
      permission,
      platform,
      platform === 'feishu' && this.feishuAccess(id)?.full,
    )
  }
  states(id: string) {
    const states: NonNullable<RemoteSession['topics']> = {}
    for (const platform of platforms) {
      const topic = this.active.get(platform + ':' + id)?.topic
      if (topic)
        states[platform] = this.active.get(topic.id)?.retrying
          ? 'retrying'
          : topic.unconfirmed
            ? 'unknown'
            : topic.failed
              ? 'failed'
              : topic.address
                ? 'ready'
                : 'waiting'
    }
    return states
  }
  enable(session: RemoteSession, platform: Platform, revision: string, sender: string) {
    ensure(session.active && !session.local, '请先恢复开发会话', 409)
    ensure(this.authorized({ id: platform, sender }), '本人账号已变化，请重新核对', 403)
    ensure(this.hub.topicPort?.(platform, revision), '请核对平台连接和配置后重试', 409)
    if (this.active.has(platform + ':' + session.id)) return
    ensure(!this.active.has(platform), '请先关闭旧版整段私聊接力，再开启话题同步', 409)
    const topic = this.topics.enable(platform, sender, session)
    this.watch({ id: platform, sender, session: session.id, chat: topic.address?.chat ?? '' }, topic)
    this.runtime.channelChanged(session.id)
  }
  private detach(l: Active) {
    l.cancel()
    for (const card of l.cards.values()) card.abort('closed')
    l.turn?.reactions.forEach((r) => r.settle())
    for (const reaction of l.queued.values()) reaction.settle()
    this.active.delete(l.topic?.id ?? l.id)
    this.hub.outbox?.wake()
    if (l.topic) this.topics.disable(l.topic)
    else this.saved.delete(l.id)
    this.runtime.channelChanged(l.session, l.id)
  }
  unlinkDirect(platform: Platform) {
    const l = this.active.get(platform)
    if (l) this.detach(l)
  }
  unlink(platform: Platform, session?: string) {
    if (!session && platform === 'feishu') this.dispatches.revoke()
    for (const l of this.active.values())
      if (l.id === platform && (!session || l.session === session)) this.detach(l)
    if (!session) this.topics.revoke(platform)
  }
  private guard(l: Active) {
    ensure(this.current(l), '同步已关闭', 403)
  }
  // Keep remote message IDs out of persisted prompts and queue snapshots.
  // The queue item's ID, not its position, follows a reordered turn.
  private accepted(l: Active, messageId: string, queuedId?: string) {
    const reaction = this.hub
      .progressPort?.({ platform: l.id, chat: l.topic?.address?.chat ?? l.chat })
      ?.react?.(messageId)
    if (!reaction) return
    if (queuedId) l.queued.set(queuedId, reaction)
    else l.turn = { reactions: [reaction] }
  }
  removeQueued(session: string, item: string) {
    for (const l of this.active.values()) {
      if (l.session !== session) continue
      l.queued.get(item)?.settle()
      l.queued.delete(item)
    }
  }
  startQueued(session: string, item: string) {
    for (const l of this.active.values()) {
      const reaction = l.queued.get(item)
      if (l.session !== session || !reaction) continue
      l.queued.delete(item)
      if (l.turn) l.turn.reactions.push(reaction)
      else l.turn = { reactions: [reaction] }
    }
  }
  finishTurn(session: string, success: boolean) {
    for (const l of this.active.values()) {
      const turn = l.turn
      if (l.session !== session || !turn) continue
      delete l.turn
      const delivery = l.delivery
      if (!success || !delivery) turn.reactions.forEach((r) => r.settle())
      else
        void delivery.then(() =>
          turn.reactions.forEach((r) => r.settle(() => !!turn.delivered && this.current(l))),
        )
    }
  }
  finishApproval(session: string, request: string, result: ApprovalResult) {
    this.dispatches.decided(session, request, result)
    const l = this.active.get('feishu:' + session)
    l?.cards.get(request)?.abort(result)
    l?.cards.delete(request)
  }
  private async decide(l: Active, id: string, allow: boolean, via: FeishuDecision) {
    this.guard(l)
    const request = this.runtime.approvals(l.session).find((a) => a.id === id)
    ensure(request && !l.priorApprovals?.has(id), '请用 !status 核对待处理的请求，审批可能已失效', 409)
    ensure(!request.questions, '请用问题卡回答或跳过提问')
    ensure(!allow || canApprove(request), '请在网页复核完整请求')
    this.runtime.decideFromFeishu(l.session, id, allow, via)
  }
  private canAnswer(l: Active, a: RemoteApproval) {
    return (
      l.id === 'feishu' &&
      !!l.topic &&
      !l.priorApprovals?.has(a.id) &&
      !!a.questions &&
      shareableQuestions(a.questions) &&
      this.runtime.canAnswerFromFeishu(l.session)
    )
  }
  private noticeText(l: Active, a: RemoteApproval) {
    if (!a.questions) return approvalText(a)
    if (this.canAnswer(l, a)) return questionText(a.id, a.questions)
    if (l.topic && !this.runtime.canAnswerFromFeishu(l.session))
      return '本轮使用 Full Access，此话题未获相同权限。请在工作台回答。'
    return 'Agent 正在等待你的回答，请在工作台查看本次提问。'
  }
  private answer(l: Active, id: string, answers: QuestionAnswer[] | null) {
    this.guard(l)
    const request = this.runtime.approvals(l.session).find((a) => a.id === id)
    ensure(request && this.canAnswer(l, request), '提问已失效或不可在此话题回答，请用 !status 核对。', 409)
    this.runtime.answerFromFeishu(l.session, id, answers)
  }
  private card(l: Active, a: RemoteApproval, check: () => void): ApprovalNotice {
    const controller = new AbortController()
    l.cards.set(a.id, controller)
    const visible = canApprove(a)
    return {
      ...this.topicCards.watch(a.id, !!a.questions),
      question: a.questions
        ? {
            questions: a.questions,
            answer: (answers) => {
              check()
              this.answer(l, a.id, answers)
            },
          }
        : undefined,
      request: a.id,
      sender: l.sender,
      label: l.topic!.agent + ' · 开发会话 #' + l.session.slice(0, 8),
      tool: visible ? a.tool : '工具请求',
      hint: a.hint,
      args: visible ? a.args : undefined,
      signal: controller.signal,
      decide: (allow, cardId) => {
        check()
        return this.decide(l, a.id, allow, { source: 'feishu-card', message: cardId })
      },
    }
  }
  recover(job: PendingPost) {
    const l = this.active.get(job.topic)
    if (!l?.topic || l.session !== job.session || !this.validPost(l, job)) return false
    this.deliver(l, job.text, job, job)
    return true
  }
  private validPost(l: Active, job: PendingPost) {
    return (
      this.current(l) &&
      l.topic?.activation === job.activation &&
      (!job.imageTopic || job.imageTopic === this.feishuAccess(l.session)?.revision)
    )
  }
  private async sendTopic(
    l: Active,
    text: string,
    options: DeliveryOptions,
    cursor?: Cursor,
    guard?: () => void,
  ) {
    ensure(l.topic, '会话未同步')
    const { approval, role } = options
    guard?.()
    const port = this.hub.topicPort?.(l.id)
    ensure(port, '平台尚未连接')
    const check = () => {
      guard?.()
      this.guard(l)
      ensure(this.hub.topicPort?.(l.id) === port, '连接已变化')
    }

    const notice =
      approval && l.id === 'feishu' && (!approval.questions || this.canAnswer(l, approval))
        ? this.card(l, approval, check)
        : undefined
    if (approval?.questions) text = this.noticeText(l, approval)
    const pictures =
      options.imageTopic && options.imageTopic === this.feishuAccess(l.session)?.revision
        ? options.imageIds
        : undefined
    const image = (id: string) => {
      const verify = () => {
        check()
        ensure(this.feishuAccess(l.session)?.revision === options.imageTopic, '飞书图片授权已变化')
      }
      verify()
      return { check: verify, bytes: this.hub.store.images.get(l.session, id).bytes }
    }
    await this.topics.send(
      l.topic,
      port,
      text,
      check,
      role,
      notice,
      pictures?.map((id) => () => image(id)),
      cursor,
    )
    check()
  }
  private deliver(l: Active, text: string, options: DeliveryOptions = {}, saved?: PendingPost) {
    const { approval, role } = options
    const outbox = this.hub.outbox
    // Sanitize before the first durable checkpoint. Replays and the
    // legacy direct link must see exactly the same display text.
    if (!approval) {
      const safe = redactChat(text)
      if (safe !== text) {
        text = safe
        options = { role }
        if (saved) {
          // Never retry an older render plan containing unmasked bytes.
          if (saved.part || saved.attemptedPart !== undefined) {
            outbox?.finish(saved, 'unknown')
            return
          }
          delete saved.parts
          delete saved.imageTopic
          delete saved.imageIds
          saved.text = safe
          outbox?.save(saved)
        }
      }
    }
    const turn = approval ? undefined : l.turn
    // Only incremental, owner-enabled messages are durable. Never replay
    // approvals, commands, status responses or a historical transcript.
    const job =
      saved ??
      (l.topic && role && !approval
        ? outbox?.enqueue({
            kind: 'topic',
            session: l.session,
            text,
            topic: l.topic.id,
            activation: l.topic.activation!,
            role,
            imageIds: options.imageTopic ? options.imageIds : undefined,
            imageTopic: options.imageTopic,
          })
        : undefined)
    l.delivery = (l.delivery ?? Promise.resolve())
      .then(async () => {
        if (outbox?.closed) return
        if (!this.current(l)) {
          if (job) outbox?.finish(job, 'skipped')
          return
        }
        if (approval && !this.runtime.approvals(l.session).some((a) => a.id === approval.id)) return
        if (l.topic) {
          if (approval && !this.hub.topicPort?.(l.id)) {
            l.notified.delete(approval.id)
            return
          }
          const first = !l.topic.address
          if (job && outbox) {
            const state = await outbox.run(
              job,
              () => this.validPost(l, job),
              (cursor, guard) => this.sendTopic(l, text, options, cursor, guard),
              () => {
                l.retrying = true
                this.runtime.refresh(l.session)
              },
            )
            if (state === 'suspended' || outbox.closed) return
            outbox.finish(job, state)
            if (state === 'skipped') {
              if (turn) turn.delivered = false
              l.retrying = false
              if (this.current(l)) this.runtime.refresh(l.session)
              return
            }
            if (state === 'unknown' && this.current(l)) l.topic.unconfirmed = true
            if (state !== 'sent') throw Error('话题投递失败')
          } else await this.sendTopic(l, text, options)
          if (first || l.topic.failed || l.retrying) {
            l.retrying = false
            delete l.topic.failed
            this.topics.save(l.topic)
            this.runtime.refresh(l.session)
          }
        } else {
          const markdown = !approval && (role === 'agent' || role === 'continuation')
          await this.hub.send(
            { platform: l.id, chat: l.chat, group: false },
            plainTopicText(text, role, markdown),
            undefined,
            markdown ? { markdown: true } : undefined,
          )
        }
        if (turn && turn.delivered !== false) turn.delivered = true
      })
      .catch(() => {
        if (turn) turn.delivered = false
        if (outbox?.closed) return
        if (job) outbox?.finish(job, 'failed')
        if (!this.current(l)) return
        if (l.topic) {
          l.retrying = false
          l.topic.failed = true
          this.topics.save(l.topic)
          this.runtime.refresh(l.session)
        }
        console.warn(l.id, '私聊同步失败，请在工作台查看记录')
      })
  }
  private watch(link: Link, topic?: Topic) {
    const notified = new Set(this.runtime.approvals(link.session).map((a) => a.id))
    const l: Active = {
      ...link,
      topic,
      priorApprovals: topic ? new Set(notified) : undefined,
      prefixes: topic ? this.runtime.livePrefixes(link.session) : undefined,
      notified,
      cards: new Map(),
      queued: new Map(),
      cancel: this.runtime.subscribe(link.session, (m) => this.publish(l, m)),
    }
    this.active.set(topic?.id ?? l.id, l)
    return l
  }
  private publish(l: Active, m?: RemoteMessage) {
    if (!m) {
      const pending = this.runtime.approvals(l.session)
      for (const id of l.cards.keys())
        if (!pending.some((a) => a.id === id && (!a.questions || this.canAnswer(l, a))))
          this.finishApproval(l.session, id, 'closed')
      for (const a of pending) {
        if (l.notified.has(a.id)) continue
        // Keep tool arguments out of proactive notices on other channels.
        const text =
          a.questions || (l.topic && l.id === 'feishu')
            ? this.noticeText(l, a)
            : '有新的工具审批，请发送 !status 核对详情。'
        this.deliver(l, text, { approval: a })
      }
      l.notified = new Set(pending.map((a) => a.id))
      return
    }
    if (m.live || !m.seq || m.role === 'tool') return
    const prior = l.prefixes?.get(m.id)
    if (prior !== undefined) {
      // A final frame may replace a draft. Never replay the pre-activation prefix via !history.
      l.prefixes?.delete(m.id)
      if (m.text.startsWith(prior) && m.text.length > prior.length) {
        // A credential can straddle activation. Never reveal the old prefix,
        // or send the suffix as if it were an independent message.
        const safe = redactChat(m.text)
        const prefix = redactChat(prior)
        const suffix = safe.startsWith(prefix) ? safe.slice(prefix.length) : ''
        this.deliver(l, suffix || hiddenContent, { role: 'continuation' })
      }
      return
    }
    if (l.topic && (m.role === 'user' || m.role === 'agent')) {
      l.topic.recent = [...l.topic.recent, m.seq].slice(-8)
      this.topics.save(l.topic)
    }
    if (m.source === l.id) return
    if (m.role === 'error') return this.deliver(l, '任务已中断或失败。发送 !status 可查看当前状态。')
    const sync =
      m.role === 'user' &&
      m.imageTopic &&
      l.topic &&
      m.imageTopic === this.feishuAccess(l.session)?.revision
    const text = m.imageIds?.length && !sync ? m.text + '\n[图片仅在工作台可见]' : m.text
    this.deliver(l, text, {
      role: m.role === 'user' ? 'user' : 'agent',
      imageIds: m.imageIds,
      imageTopic: sync ? m.imageTopic : undefined,
    })
  }
  private status(session: string, l: Active) {
    const { session: s, approvals, queue } = this.runtime.detail(session)
    const mode = this.permission(session, s.permission, l.id)
    return [
      '「' +
        (l.topic ? '开发会话 #' + s.id.slice(0, 8) : s.title) +
        '」 · ' +
        s.agent +
        ' · ' +
        (s.awaitingAnswer ? '待回答' : approvals.length ? '待审批' : s.thinking ? '执行中' : '空闲'),
      '当前入口权限 · ' + (nativePermissions[s.agent]?.[mode] ?? mode),
      ...(l.topic && l.id === 'feishu' && mode !== s.permission
        ? ['网页已开启 Full Access，可在网页「同步会话」单独授权此话题。']
        : []),
      ...(queue
        ? ['排队 ' + queue.items.length + ' 条' + (queue.paused ? ' · 已暂停' : '') + ' · !queue 查看']
        : []),
      ...approvals.filter((a) => !l.priorApprovals?.has(a.id)).map((a) => this.noticeText(l, a)),
    ].join('\n')
  }

  // Re-offer approvals which could not be sent while disconnected, only if still live.
  connected() {
    const live = new Set<string>()
    this.dispatches.connected(live)
    for (const l of this.active.values()) {
      if (!l.topic || !this.current(l)) continue
      for (const a of this.runtime.approvals(l.session)) live.add(a.id)
      this.publish(l)
    }
    void this.topicCards.reconcile(live).catch(() => console.warn('审批卡状态核对失败'))
  }
  historyTopics() {
    return [...this.active.values()].flatMap((l) => {
      const t = l.topic
      const a = t?.address
      if (!this.current(l) || !t?.enabled || !a?.threadId || !a.chat || !a.root) return []
      return [
        {
          chat: a.chat,
          sender: t.sender,
          topic: { root: a.root, threadId: a.threadId },
          since: t.since,
          activation: t.activation,
        },
      ]
    })
  }

  // Topic events are terminal. A failed lookup is never a bot conversation.
  routeTopic(e: Source) {
    if (e.group || !this.authorized({ id: e.platform, sender: e.sender })) return
    const candidates = [...this.active.values()].filter((v) => v.topic && referencesTopic(v.topic, e))
    if (candidates.length !== 1) return
    const l = candidates[0]
    if (!l.topic?.address || !matchesTopic(l.topic, e) || (e.created && e.created < l.topic.since)) return
    return {
      session: l.session,
      activation: l.topic.activation,
      access: l.topic.accessRevision,
      receive: (commit?: () => void) => this.receiveTopic(l, e, commit),
    }
  }

  private async receiveTopic(l: Active, e: Source, commit?: () => void) {
    // The queued event belongs to this activation, even if it was disabled and reopened.
    if (!this.current(l) || !l.topic?.address || !matchesTopic(l.topic, e)) return
    // The owner may reply before the first Agent response creates a thread.
    if (e.threadId && !l.topic.address.threadId && e.root === l.topic.address.root) {
      l.topic.address.threadId = e.threadId
      this.topics.save(l.topic)
    }
    if (e.text.trim().split(/\s+/)[0] === '!leave') {
      const address = l.topic.address
      this.detach(l)
      await this.hub
        .topicPort?.(l.id)
        ?.reply(address, '已关闭此话题的同步。')
        .catch(() => console.warn(l.id, '关闭同步后未能发送确认'))
      return
    }
    const response = await this.command(l, e, commit).catch((err) => {
      // The inbox retains unexpected storage failures for a bounded retry.
      if (commit && !(err instanceof Problem)) throw err
      return err instanceof Problem ? err.message : '处理失败，请在工作台核对。'
    })
    if (response && this.current(l)) this.deliver(l, response)
  }

  // undefined delegates ordinary direct messages to the hub.
  async receiveDirect(e: Source): Promise<string | undefined> {
    const link = { id: e.platform, chat: e.chat, sender: e.sender }
    if (e.group || !this.authorized(link)) return
    const text = e.text.trim()
    const [cmd, id, extra] = text.split(/\s+/)
    if (
      this.hub.topicPort?.(e.platform) ||
      [...this.active.values()].some((l) => l.id === e.platform && l.topic)
    ) {
      if (cmd === '!use' && z.string().uuid().safeParse(id).success)
        return '请在开发会话中点击「同步会话」开启本人话题同步。'
      if (cmd === '!list' || cmd === '!help')
        return '开发会话请在网页开启同步，在对应私聊话题中回复或发送 !status。'
    }
    if (cmd === '!list') {
      return this.runtime
        .index()
        .sessions.filter((s) => s.active && !s.plugin)
        .sort((a, b) => b.updated - a.updated)
        .map((s) => '!use ' + s.id + ' ' + s.agent + ' · ' + s.title)
        .join('\n')
    }
    if (cmd === '!help')
      return '本机开发 · !use 会话ID · !status · !history · !stop · !leave\n排队 · !queue · !cancel 消息ID · !pause · !continue\n审批 · !approve 请求ID 或 !reject 请求ID'
    if (cmd === '!use' && z.string().uuid().safeParse(id).success) {
      const s = this.runtime.detail(id).session
      ensure(!s.plugin, '插件仅支持本人网页会话', 403)
      ensure(!this.hub.store.reviewDrafts.get(id), '请先在工作台处理群写入草稿', 409)
      ensure(s.active && !extra, '请在网页恢复会话后使用 !use 会话ID')
      for (const other of this.hub.store.sessions.privateChats('admin')) {
        if (other.owner === 'admin' && other.links.some((l) => !l.group && l.platform === e.platform))
          this.hub.update(other, { unlink: e.platform })
      }
      const previous = this.active.get(e.platform)
      if (previous?.session === id && previous.chat === e.chat && previous.sender === e.sender)
        return '已关联开发会话。\n' + this.status(id, previous)
      this.unlinkDirect(e.platform)
      const next = this.watch(this.saved.put({ ...link, session: id }))
      this.runtime.channelChanged(id)
      return '已关联开发会话，后续问答将同步到这个私聊。\n' + this.status(id, next)
    }
    if (['!use', '!bot', '!dev', '!id'].includes(cmd)) return
    const l = this.active.get(e.platform)
    if (!l || l.chat !== e.chat || e.sender !== l.sender) return
    return this.command(l, e)
  }
  private async command(l: Active, e: Source, commit?: () => void) {
    this.guard(l)
    const text = e.text.trim()
    const [cmd, id, extra] = text.split(/\s+/)
    const session = l.session
    if (cmd === '!leave') {
      this.detach(l)
      return '已退出同步'
    }
    if (cmd === '!status') return this.status(session, l)
    if (['!queue', '!cancel', '!pause', '!continue'].includes(cmd)) {
      const q = this.runtime.detail(session).queue
      if (!q) return '没有排队中的消息'
      if (cmd === '!queue') {
        const own = q.items.flatMap((x, i) =>
          x.source === l.id
            ? [
                String(i + 1) +
                  '. ' +
                  redactChat(x.text).replace(/\s+/g, ' ').slice(0, 80) +
                  '\n!cancel ' +
                  x.id,
              ]
            : [],
        )
        return [
          '待执行 ' + q.items.length + ' 条' + (q.paused ? ' · 已暂停' : '') + '，仅展示本私聊提交的内容。',
          ...own,
        ].join('\n')
      }
      const action = cmd === '!cancel' ? 'remove' : cmd === '!pause' ? 'pause' : 'resume'
      if (cmd === '!cancel')
        ensure(
          id && !extra && q.items.some((x) => x.id === id && x.source === l.id),
          '请用 !queue 确认本私聊的消息 ID',
          409,
        )
      else ensure(!id, '请核对指令格式')
      await this.runtime.request(
        {
          op: 'queue',
          id: session,
          revision: q.revision,
          action,
          ...(cmd === '!cancel' ? { item: id } : {}),
        },
        () => this.guard(l),
        l.id,
      )
      return cmd === '!cancel'
        ? '已移除排队消息'
        : cmd === '!pause'
          ? '已暂停队列，当前任务继续执行'
          : '已恢复队列'
    }
    if (cmd === '!history') {
      return (
        this.runtime
          .detail(session)
          .messages.filter(
            (m) =>
              !m.live &&
              (!l.topic || (m.seq && l.topic.recent.includes(m.seq))) &&
              (m.role === 'user' || m.role === 'agent'),
          )
          .slice(-8)
          .map((m) => (m.role === 'user' ? '我' : '助手') + ' · ' + redactChat(m.text).slice(0, 800))
          .join('\n\n') || '暂无已完成的消息'
      )
    }
    if (cmd === '!stop') {
      await this.runtime.request({ op: 'action', id: session, action: 'abort' })
      return '已请求停止'
    }
    if (cmd === '!answer' || cmd === '!skip') {
      ensure(
        l.topic && l.id === 'feishu' && id && !e.imageKeys?.length,
        '请在对应的本人编程话题中按问题卡指引回答',
      )
      const skip = cmd === '!skip'
      const answers = skip ? null : textAnswers(text.replace(/^!answer\s+\S+\s*/, ''))
      ensure(
        answers !== undefined && !(skip && extra),
        '请按题目顺序每行写一个答案。用序号选择，多选用逗号，自填用 = 开头。',
      )
      this.answer(l, id, answers)
      return skip ? '已跳过提问' : '已提交回答'
    }
    if (cmd === '!approve' || cmd === '!reject') {
      ensure(id && !extra, '请核对审批请求 ID')
      const allow = cmd === '!approve'
      await this.decide(l, id, allow, { source: 'feishu-command', message: e.id })
      return allow ? '已允许一次' : '已拒绝'
    }
    if (text.startsWith('!'))
      return l.topic
        ? '话题接力 · !status · !history · !stop · !leave · !queue · !cancel 消息ID · !pause · !continue · !approve 或 !reject 请求ID\n提问 · !answer 请求ID 答案 或 !skip 请求ID'
        : '发送 !help 查看可用指令。'
    // A delayed delivery from before elevation must never start a privileged turn.
    const { created } = e
    const authorize = () => {
      this.guard(l)
      if (l.topic?.fullSince)
        ensure(created && created > l.topic.fullSince, '权限已变化，请核对后在话题中重新发送。', 409)
    }
    authorize()
    const imageIds = e.imageKeys
      ? await this.hub.attachImages(
          session,
          { message: e.id, keys: e.imageKeys },
          AbortSignal.timeout(imageDownloadTimeout(e.imageKeys.length) + 5000),
          () => this.current(l),
        )
      : undefined
    authorize()
    const result = await this.runtime.request(
      { op: 'send', id: session, text, delivery: 'queue', imageIds },
      authorize,
      l.id,
      (queuedId) => this.accepted(l, e.id, queuedId),
      commit,
    )
    if (result && 'queued' in result)
      return (
        '已排队 · 第 ' +
        result.queued +
        ' 条' +
        ('paused' in result && result.paused ? ' · 队列已暂停' : '') +
        '，发送 !queue 可查看或移除。'
      )
    return ''
  }
}
