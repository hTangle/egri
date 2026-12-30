import { matchesSavedQuote, type ReadQuote } from './feishu-quotes.ts'
import { automaticWindow, recoveryWindow, report, reviewKey, reviewRows } from './recovery.ts'
import { picturePrompt } from '../shared.ts'
import { liveActivitySource } from './agent-activity.ts'
import { randomUUID } from 'node:crypto'
import type { Client } from '@larksuiteoapi/node-sdk'
import type { Source } from '../shared.ts'
import { ensure, type Hub } from './hub.ts'
import { Records, hash } from './store.ts'
import { bounded, transient } from './feishu-outbox.ts'
import { feishuContent } from './feishu-images.ts'
import { ownerReviewEvent } from './code/private-review.ts'
import { reviewLinks } from './code/merge-request.ts'

type Address = {
  gap?: () => void
  images?: boolean
  quotes?: boolean
  chat: string
  sender: string
  topic?: { root: string; threadId: string }
}
export type ReadPrivate = (address: Address, since: number, until: number) => Promise<Source[]>

export function privateHistory(
  api: Pick<Client['im']['message'], 'list'>,
  signal: AbortSignal,
): ReadPrivate {
  return async ({ chat, sender, topic, images, quotes, gap }, since, until) => {
    const events: Source[] = []
    const visited = new Set<string>()
    const ids = new Set<string>()
    let page: string | undefined
    for (;;) {
      signal.throwIfAborted()
      const response = await bounded(
        api.list({
          params: {
            container_id_type: topic ? 'thread' : 'chat',
            container_id: topic?.threadId ?? chat,
            sort_type: 'ByCreateTimeDesc',
            ...(!topic
              ? {
                  start_time: String(Math.floor(since / 1000)),
                  end_time: String(Math.floor(until / 1000) + 1),
                }
              : {}),
            page_size: 50,
            ...(page ? { page_token: page } : {}),
          },
        }),
        signal,
        6000,
      )
      if (response.code || !response.data?.items)
        throw Object.assign(Error('飞书私聊补查失败'), { code: response.code })
      let past = false
      for (const m of response.data.items) {
        const created = Number(m.create_time)
        if (created > 0 && created < since) past = true
        if (
          !m.message_id ||
          m.chat_id !== chat ||
          !('chat_type' in m) ||
          m.chat_type !== 'p2p' ||
          m.sender?.sender_type !== 'user' ||
          m.sender.id_type !== 'open_id' ||
          m.sender.id !== sender ||
          (topic
            ? m.root_id !== topic.root || m.thread_id !== topic.threadId || m.message_id === topic.root
            : m.thread_id || (!quotes && (m.root_id || m.parent_id))) ||
          m.deleted ||
          m.updated ||
          m.mentions?.length ||
          !Number.isFinite(created) ||
          created < since ||
          created > until ||
          (m.msg_type !== 'text' && m.msg_type !== 'post' && !(images && m.msg_type === 'image'))
        )
          continue
        // Feishu also encodes pasted plain text as a rich post.
        const parsed = feishuContent(m.msg_type, m.body?.content ?? '')
        if (!parsed || (!images && parsed.keys.length) || parsed.addressed.length || ids.has(m.message_id))
          continue
        ids.add(m.message_id)
        const text = parsed.text.trim() || (parsed.keys.length ? picturePrompt : '')
        if (!text || text.startsWith('!') || text.length > 32000) continue
        events.push({
          id: m.message_id,
          ...(parsed.keys.length ? { imageKeys: parsed.keys } : {}),
          ...(topic || m.root_id || m.parent_id
            ? { root: m.root_id, threadId: m.thread_id, parent: m.parent_id }
            : {}),
          platform: 'feishu',
          chat,
          sender,
          group: false,
          mention: false,
          text,
          created,
        })
      }
      if (!response.data.has_more || past) break
      page = response.data.page_token
      if (!page || visited.has(page)) throw Error('飞书历史分页不完整')
      if (visited.size >= 19) {
        gap?.()
        break
      }
      visited.add(page)
    }
    return events.reverse().sort((a, b) => a.created! - b.created!)
  }
}

type Pending = {
  liveEpoch?: string
  review?: string
  id: string
  scope: string
  event: Source
  time: number
  lookupScope?: string
  repositoryScope?: string
}
type Checkpoint = { id: string; scope: string; since: number }
const windowMs = automaticWindow

// Only an established owner-to-personal-assistant conversation can be replayed.
// Never infer a new route from history or dispatch recovered text as a command.
export class FeishuInbox {
  private hub: Hub
  private pending: Records<Pending>
  private checkpoints: Records<Checkpoint>
  private heartbeat?: NodeJS.Timeout
  private timer?: NodeJS.Timeout
  private retry?: NodeJS.Timeout
  private generation = 0
  private liveEpoch = randomUUID()
  private catchingUp = false
  private answering = false
  private readQuote?: ReadQuote
  private refs: Records<{ id: string }>

  constructor(hub: Hub) {
    this.hub = hub
    this.refs = new Records(hub.store.db, 'feishu_direct_refs')
    hub.rememberCard = (scope, id) => this.remember(scope, id)
    this.pending = new Records(hub.store.db, 'feishu_inbox')
    this.checkpoints = new Records(hub.store.db, 'feishu_checkpoint')
  }
  // Retry only the latest failed review, after rereading the original P2P
  // message. The caller cannot supply text, MR selectors or a destination.
  async retryReview(failed: string, read: ReadPrivate) {
    const route = this.route()
    const { store } = this.hub
    ensure(route && !route.session.job && !this.answering, '本人私聊未就绪或仍在处理', 409)
    const history = store.history(route.session.id)
    const [question, error] = history.slice(-2)
    ensure(
      error?.id === failed &&
        error.role === 'error' &&
        question?.role === 'user' &&
        question.source === 'feishu' &&
        !question.imageIds &&
        reviewLinks(question.body).length &&
        route.session.status === 'failed',
      '只能重试本人私聊中最近失败的 MR 请求',
      409,
    )
    const { chat, sender } = route
    // Retries are timestamped when they run. Match the original Feishu event,
    // even if the last attempt ran much later or timed out.
    let sent = question.time
    for (let i = history.length - 4; i >= 0; i -= 2) {
      const earlier = history[i]
      if (
        history[i + 1].role !== 'error' ||
        earlier.role !== 'user' ||
        earlier.source !== 'feishu' ||
        earlier.body !== question.body
      )
        break
      sent = earlier.time
    }
    const rows = await read({ chat, sender }, sent - 600000, sent + 10000)
    const matches = rows.filter(
      (e) =>
        e.chat === chat &&
        e.sender === sender &&
        e.text.trim() === question.body.trim() &&
        ownerReviewEvent(this.hub, e) &&
        store.db.prepare('SELECT 1 FROM received WHERE id=?').get(JSON.stringify(['feishu', chat, e.id])),
    )
    const current = this.route()
    ensure(
      matches.length === 1 &&
        current &&
        current.scope === route.scope &&
        !current.session.job &&
        !this.answering &&
        this.hub.platforms.feishu === 'online' &&
        store.history(current.session.id, 1)[0]?.id === failed,
      '原消息或私聊授权已变化，请在本人私聊重新发起',
      409,
    )
    const e = matches[0]
    current.session.privateTurn = {
      scope: current.scope,
      sourceId: e.id,
      started: Date.now(),
      restarts: 0,
      uuid: randomUUID(),
    }
    this.hub.post(current.session, e.text.trim(), 'feishu', e)
  }
  private route() {
    const hub = this.hub
    const app = hub.outbox?.scope()
    const user = hub.store.accounts.get('admin')
    const sender = user?.ids.feishu
    const bot = hub.platformBots.feishu && hub.store.bots.get(hub.platformBots.feishu)
    if (
      !app ||
      !user ||
      !sender ||
      !hub.personal ||
      !bot ||
      bot.backend !== 'personal' ||
      (bot.policy && bot.policy !== 'auto')
    )
      return
    const matches = hub.store.sessions
      .privateChats(user.id)
      .filter(
        (s) =>
          s.inbox === 'feishu' &&
          s.bot === bot.id &&
          !s.agent &&
          !s.code &&
          !s.codeVersion &&
          !s.groupRoom &&
          s.links.length === 1 &&
          s.links[0].platform === 'feishu' &&
          !s.links[0].group &&
          !s.links[0].thread,
      )
    if (matches.length !== 1 || !hub.canRead(user, matches[0])) return
    const session = matches[0]
    const chat = session.links[0].chat
    const scope = hash(
      JSON.stringify([
        app,
        bot.id,
        bot.model,
        bot.prompt,
        sender,
        chat,
        session.id,
        ...bot.skills,
        ...(bot.persona?.private || bot.privateMemory ? [bot.persona?.private, bot.privateMemory] : []),
      ]),
    )
    return { session, chat, sender, scope, bot }
  }
  // The SDK may ACK immediately after this returns. Commit the event and its
  // deduplication key together, before any await or model invocation.
  reviews(action?: { key: string; allow: boolean }) {
    const route = this.route()
    const result = reviewRows(
      this.pending,
      (e) =>
        route && route.sender === e.sender && route.chat === e.chat
          ? { scope: route.scope, session: route.session.id }
          : undefined,
      action,
    )
    if (action && result.length) this.schedule()
    return result
  }
  private remember(scope: string, id: string) {
    this.refs.put({ id: hash(JSON.stringify([scope, id])) })
    this.refs.db.exec(
      'DELETE FROM feishu_direct_refs WHERE rowid <= (SELECT max(rowid) FROM feishu_direct_refs) - 4096',
    )
  }
  receive(event: Source, history = false) {
    if (
      event.platform !== 'feishu' ||
      event.group ||
      event.threadId ||
      ((event.parent || event.root) && (this.hub.native?.routeTopic(event) || event.imageKeys)) ||
      event.mention ||
      event.addressed ||
      (event.imageKeys && !history && !(event.created && event.created < Date.now() - automaticWindow)) ||
      !event.id ||
      !event.text.trim() ||
      event.text.trimStart().startsWith('!') ||
      event.text.length > 32000
    )
      return false
    const route = this.route()
    if (!route || route.chat !== event.chat || route.sender !== event.sender) return false
    const quoted = !!(event.root || event.parent)
    if (
      quoted &&
      !this.readQuote &&
      !this.hub.topicPort?.('feishu')?.directQuote?.(event) &&
      [event.root, event.parent].some((id) => id && !this.refs.get(hash(JSON.stringify([route.scope, id]))))
    )
      return false
    this.hub.store.transaction(() => {
      if (!this.hub.accept(event)) return
      this.pending.put({
        id: event.id,
        liveEpoch: history ? undefined : this.liveEpoch,
        scope: route.scope,
        time: Date.now(),
        event,
        // The verified owner's assistant can both inspect and propose work.
        // Do not let the shared repository keyword matcher preempt its decision.
        lookupScope:
          quoted ||
          ownerReviewEvent(this.hub, event) ||
          (this.hub.native && this.hub.personalRoots?.length && this.hub.topicPort?.('feishu')?.privateCard)
            ? undefined
            : this.hub.sharing?.lookupScope(event),
        review: reviewKey(event, history),
      })
    })
    this.schedule()
    return true
  }
  private schedule(delay = 0) {
    if (this.timer || this.catchingUp || !this.heartbeat) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      try {
        this.drain()
      } catch {
        console.warn('飞书私聊暂未入会话，将重试')
        this.schedule(5000)
      }
    }, delay)
    this.timer.unref()
  }
  private drain() {
    if (this.answering) return
    const route = this.route()
    this.reviews()
    const pending = this.pending
      .all()
      .filter((r) => !r.review)
      .sort((a, b) => (a.event.created ?? a.time) - (b.event.created ?? b.time))
    for (const row of pending) {
      if (route && route.scope === row.scope && row.time < Date.now() - windowMs) {
        this.pending.put({ ...row, review: randomUUID() })
        continue
      }
      if (!route || route.scope !== row.scope) {
        this.pending.delete(row.id)
        continue
      }
      if (row.event.imageKeys && row.event.imageKeys.length > this.hub.store.images.limit) {
        this.pending.put({ ...row, review: randomUUID() })
        continue
      }
      if (route.session.job) return this.schedule(500)
      const { event, scope } = row
      if (event.root || event.parent) {
        if (this.hub.native?.routeTopic(event)) {
          this.pending.delete(row.id)
          continue
        }
        const missing = [...new Set([event.root, event.parent])].filter(
          (id): id is string => !!id && !this.refs.get(hash(JSON.stringify([scope, id]))),
        )
        if (missing.length && !this.hub.topicPort?.('feishu')?.directQuote?.(event)) {
          if (!this.readQuote) {
            this.pending.put({ ...row, review: randomUUID() })
            continue
          }
          const read = this.readQuote
          const generation = this.generation
          const current = () =>
            generation === this.generation &&
            this.route()?.scope === scope &&
            this.pending.get(row.id)?.scope === scope
          this.answering = true
          void Promise.all(missing.map((id) => read(event, id)))
            .then((refs) => {
              if (!current()) return
              if (refs.every((ref) => matchesSavedQuote(this.hub.store, route.session.id, ref))) {
                for (const id of missing) this.remember(scope, id)
              } else {
                this.pending.delete(row.id)
                report(this.hub, '本人私聊', '引用来源未确认，未交给个人助手。请直接在普通私聊重新提问。')
              }
            })
            .catch(() => {
              if (!current()) return
              this.pending.put({ ...row, review: randomUUID() })
              report(this.hub, '本人私聊', '暂时无法查验引用，已保留待核对。')
            })
            .finally(() => {
              this.answering = false
              this.schedule()
            })
          return
        }
      }
      // Persist the receipt before any asynchronous retrieval. Do not let an
      // interrupted lookup switch the original request to a new set of grants.
      if (row.lookupScope) {
        const sharing = this.hub.sharing
        if (!sharing || sharing.lookupScope(event) !== row.lookupScope) {
          this.pending.put({ ...row, review: randomUUID() })
          continue
        }
        const generation = this.generation
        const current = () =>
          generation === this.generation &&
          this.route()?.scope === scope &&
          this.pending.get(row.id)?.lookupScope === row.lookupScope
        this.answering = true
        void sharing
          .route(event, current)
          .then((result) => {
            if (!current()) return
            this.pending.put({
              ...row,
              lookupScope: undefined,
              repositoryScope: result === 'code' ? row.lookupScope : undefined,
              review: result === 'stale' ? randomUUID() : undefined,
            })
          })
          .catch(() => {
            if (current()) this.pending.put({ ...row, review: randomUUID() })
          })
          .finally(() => {
            this.answering = false
            this.schedule()
          })
        return
      }
      if (row.repositoryScope) {
        // The receipt is already reserved. Never replay an interrupted model
        // call or turn a revoked code question into a private memory turn.
        this.pending.delete(row.id)
        const sharing = this.hub.sharing
        const current = () =>
          this.route()?.scope === row.scope && sharing?.lookupScope(row.event) === row.repositoryScope
        if (!sharing || !current()) continue
        this.answering = true
        let markdown = false
        void sharing
          .answer(row.event, current, () => {
            markdown = true
          })
          .then(async (text) => {
            if (text && current())
              await this.hub.send(
                { platform: 'feishu', chat: route.chat },
                text,
                undefined,
                markdown ? { markdown: true } : undefined,
              )
          })
          .catch(() => console.warn('飞书只读代码问答未送达'))
          .finally(() => {
            this.answering = false
            this.schedule()
          })
        return
      }
      this.hub.store.transaction(() => {
        this.pending.delete(row.id)
        if (!row.event.imageKeys)
          route.session.privateTurn = {
            scope: route.scope,
            sourceId: row.event.id,
            quoted: event.root || event.parent ? true : undefined,
            started: Date.now(),
            restarts: 0,
            uuid: randomUUID(),
          }
        this.remember(scope, row.id)
        if (row.liveEpoch === this.liveEpoch)
          liveActivitySource(
            row.event,
            () => row.liveEpoch === this.liveEpoch && this.route()?.scope === scope,
          )
        this.hub.post(route.session, row.event.text, 'feishu', row.event)
      })
      if (pending.length > 1) this.schedule(500)
      return
    }
  }
  private resume() {
    const route = this.route()
    const { store } = this.hub
    for (const s of store.sessions.jobs()) {
      const turn = s.privateTurn
      if (!turn || s.status !== 'waiting') continue
      const question = store.history(s.id, 1)[0]
      if (
        !route ||
        s.id !== route.session.id ||
        turn.scope !== route.scope ||
        s.holdReply ||
        s.replyTo?.platform !== 'feishu' ||
        s.replyTo.chat !== route.chat ||
        s.replyTo.group ||
        s.replyTo.thread ||
        s.replyOrigin?.scope !== this.hub.outbox?.scope() ||
        s.replyOrigin?.sender !== hash(route.sender) ||
        !question ||
        question.id !== turn.question ||
        question.role !== 'user' ||
        question.source !== 'feishu' ||
        turn.started < Date.now() - windowMs ||
        turn.restarts >= 2
      ) {
        store.interrupt(s)
        this.hub.changed()
        continue
      }
      turn.restarts++
      this.hub.resumePrivate(s, route.bot)
    }
  }
  reset() {
    this.checkpoints.delete('owner')
    this.hub.store.db.exec('DELETE FROM feishu_inbox; DELETE FROM feishu_direct_refs')
  }
  offline() {
    this.liveEpoch = randomUUID()
    ++this.generation
    clearInterval(this.heartbeat)
    clearTimeout(this.timer)
    clearTimeout(this.retry)
    this.retry = this.timer = this.heartbeat = undefined
    this.catchingUp = false
  }
  online(read?: ReadPrivate, readQuote?: ReadQuote) {
    this.offline()
    this.readQuote = readQuote
    const generation = this.generation
    this.resume()
    const previous = this.checkpoints.get('owner')
    const route = this.route()
    const until = Date.now()
    const checkpoint = () => {
      if (this.catchingUp || this.retry) return
      const current = this.route()
      if (!current) return this.checkpoints.delete('owner')
      const last = this.checkpoints.get('owner')
      const since = last?.scope === current.scope ? Math.max(last.since, Date.now() - 30000) : Date.now()
      this.checkpoints.put({ id: 'owner', scope: current.scope, since })
    }
    this.heartbeat = setInterval(() => {
      try {
        checkpoint()
      } catch {
        console.warn('飞书私聊检查点未能保存')
      }
    }, 30000)
    this.heartbeat.unref()
    if (!read || !route || previous?.scope !== route.scope || previous.since >= until) {
      checkpoint()
      this.schedule()
      return
    }
    this.catchingUp = true
    const since = Math.max(previous.since, until - recoveryWindow)
    if (since > previous.since) report(this.hub, '本人私聊', '断线超过 24 小时，较早消息请手动核对')
    const recover = async (attempt: number) => {
      this.retry = undefined
      try {
        if (this.generation !== generation || this.route()?.scope !== route.scope) return
        let incomplete = false
        const events = await read(
          {
            chat: route.chat,
            sender: route.sender,
            images: true,
            quotes: !!readQuote,
            gap: () => {
              incomplete = true
            },
          },
          since,
          until,
        )
        if (this.generation !== generation || this.route()?.scope !== route.scope) return
        if (incomplete) report(this.hub, '本人私聊', '超过 1000 条，请核对更早的消息')
        for (const event of events) this.receive(event, true)
      } catch (error) {
        if (this.generation !== generation) return
        if (attempt < 2 && transient(error)) {
          this.retry = setTimeout(() => void recover(attempt + 1), 1000 * 3 ** attempt)
          this.retry.unref()
        } else report(this.hub, '本人私聊', '补查未完成，请核对飞书原消息')
      } finally {
        if (this.generation === generation) {
          this.catchingUp = false
          this.schedule()
        }
      }
    }
    void recover(0)
  }
}
