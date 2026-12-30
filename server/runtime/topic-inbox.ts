import { randomUUID } from 'node:crypto'
import { automaticWindow, recoveryWindow, report, reviewKey, reviewRows } from '../recovery.ts'
import type { Source } from '../../shared.ts'
import type { Hub } from '../hub.ts'
import type { ReadPrivate } from '../feishu-inbox.ts'
import { Records, hash } from '../store.ts'
import { transient } from '../feishu-outbox.ts'
import { setTimeout as delay } from 'node:timers/promises'

const horizon = automaticWindow
type Row = { review?: string; id: string; scope: string; time: number; event: Source }
type Clock = { id: string; scope: string; since: number }

// Receipts describe *unstarted* work. Once a task has entered the runtime or
// its queue, only the runtime owns it, even if the process dies immediately.
export class TopicInbox {
  private hub: Hub
  private rows: Records<Row>
  private clocks: Records<Clock>
  private interval?: NodeJS.Timeout
  private onlineSignal?: AbortController
  private draining = false
  private reading = false
  private scheduled?: NodeJS.Timeout
  constructor(hub: Hub) {
    this.hub = hub
    this.rows = new Records(hub.store.db, 'runtime_topic_inbox')
    this.clocks = new Records(hub.store.db, 'feishu_checkpoint')
  }
  private route(e: Source) {
    const route = this.hub.native?.routeTopic(e)
    const app = this.hub.outbox?.scope()
    if (!route?.activation || !app) return
    return {
      ...route,
      scope: hash(JSON.stringify([app, route.session, route.activation, route.access, e.sender, e.chat])),
    }
  }
  reviews(action?: { key: string; allow: boolean }) {
    const result = reviewRows(this.rows, (e) => this.route(e), action)
    if (action && result.length) this.schedule()
    return result
  }
  receive(event: Source, history = false) {
    if (
      event.platform !== 'feishu' ||
      event.group ||
      !(event.root || event.parent || event.threadId) ||
      !event.id ||
      !event.text.trim() ||
      event.text.trimStart().startsWith('!') ||
      (!history && event.imageKeys && !(event.created && event.created < Date.now() - automaticWindow))
    )
      return false
    const route = this.route(event)
    if (!route) return false
    const id = JSON.stringify([event.chat, event.id])
    this.hub.store.transaction(() => {
      if (this.hub.accept(event))
        this.rows.put({
          id,
          scope: route.scope,
          time: Date.now(),
          event,
          review: reviewKey(event, history),
        })
    })
    this.schedule()
    return true
  }
  private schedule(wait = 0) {
    if (this.scheduled || !this.onlineSignal || this.draining || this.reading) return
    this.scheduled = setTimeout(() => {
      this.scheduled = undefined
      void this.drain()
    }, wait)
    this.scheduled.unref()
  }
  private async drain() {
    this.draining = true
    let retry = 0
    try {
      const signal = this.onlineSignal?.signal
      if (!signal) return
      this.reviews()
      const pending = this.rows
        .all()
        .filter((r) => !r.review)
        .sort((a, b) => (a.event.created ?? a.time) - (b.event.created ?? b.time))
      for (const row of pending) {
        if (signal.aborted) return
        const route = this.route(row.event)
        if (route && route.scope === row.scope && row.time < Date.now() - horizon) {
          this.rows.put({ ...row, review: randomUUID() })
          continue
        }
        if (!route || route.scope !== row.scope) {
          this.rows.delete(row.id)
          continue
        }
        let committed = false
        await route.receive(() => {
          // This runs inside the transaction adding the prompt or queue item.
          signal.throwIfAborted()
          if (this.route(row.event)?.scope !== row.scope || !this.rows.get(row.id))
            throw Error('话题已变化')
          this.rows.delete(row.id)
          committed = true
        })
        // A rejected command has already produced feedback. Never keep
        // retrying it later with different permissions.
        if (!committed && !signal.aborted) this.rows.delete(row.id)
      }
    } catch {
      retry = 3000
      console.warn('飞书开发话题入站未完成，将重新核对')
    } finally {
      this.draining = false
      if (
        this.onlineSignal &&
        (retry ||
          this.rows.db
            .prepare(
              "SELECT 1 FROM runtime_topic_inbox WHERE json_extract(json,'$.review') IS NULL LIMIT 1",
            )
            .get())
      )
        this.schedule(retry)
    }
  }
  reset() {
    this.rows.db.exec('DELETE FROM runtime_topic_inbox')
    this.clocks.delete('topics')
  }
  offline() {
    this.onlineSignal?.abort()
    this.onlineSignal = undefined
    clearInterval(this.interval)
    clearTimeout(this.scheduled)
    this.scheduled = undefined
    this.reading = false
  }
  online(read?: ReadPrivate) {
    this.offline()
    const app = this.hub.outbox?.scope()
    if (!app || !this.hub.native) return
    this.onlineSignal = new AbortController()
    const signal = this.onlineSignal.signal
    const until = Date.now()
    const old = this.clocks.get('topics')
    const since = old?.scope === app ? Math.max(old.since, until - recoveryWindow) : until
    const tick = () => {
      if (!this.reading && !signal.aborted)
        this.clocks.put({ id: 'topics', scope: app, since: Math.max(since, Date.now() - 30000) })
    }
    this.interval = setInterval(() => {
      try {
        tick()
      } catch {
        console.warn('飞书话题检查点写入失败')
      }
    }, 30000)
    this.interval.unref()
    if (!read || since >= until) {
      tick()
      this.schedule()
      return
    }
    const topics = this.hub.native.historyTopics()
    if (topics.length && old && old.since < since)
      report(this.hub, '编程话题', '断线超过 24 小时，请核对较早的消息')
    this.reading = true
    const catchUp = async () => {
      for (const target of topics) {
        for (let n = 0; n < 3 && !signal.aborted; n++) {
          try {
            let incomplete = false
            const events = await read(
              {
                ...target,
                images: true,
                gap: () => {
                  incomplete = true
                },
              },
              Math.max(since, target.since),
              until,
            )
            if (signal.aborted) return
            if (incomplete) report(this.hub, '编程话题', '超过 1000 条，请核对更早的消息')
            for (const event of events) {
              const route = this.route(event)
              if (route && route.activation === target.activation) this.receive(event, true)
            }
            break
          } catch (error) {
            if (signal.aborted) return
            if (n >= 2 || !transient(error)) {
              report(this.hub, '编程话题', '补查未完成，请核对飞书原消息')
              break
            }
            await delay(1000 * (n + 1), undefined, { signal }).catch(() => {})
          }
        }
      }
    }
    void catchUp().finally(() => {
      if (signal.aborted) return
      this.reading = false
      this.schedule()
    })
  }
}
