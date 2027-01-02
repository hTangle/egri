import { report } from './recovery.ts'
import { randomUUID } from 'node:crypto'
import type { Channel, DeliveryState } from '../shared.ts'
import type { TopicRole } from './runtime/topics.ts'
import type { Store } from './store.ts'

type Reply = {
  kind: 'reply'
  privateScope?: string
  ownerConfig?: string
  dispatchId?: string
  dispatchBinding?: string
  dispatchTitle?: string
  mrReview?: true
  to: Channel
  owner: string
  bot: string
  policy: string
  sender?: string
  groupOrigin?: string
  editing?: boolean
  card?: {
    id: string
    seconds: number
    attempted?: boolean
    stream?: import('./feishu-stream.ts').StreamCard
  }
}
type TopicPost = {
  kind: 'topic'
  topic: string
  activation: string
  role: TopicRole
  imageIds?: string[]
  imageTopic?: string
}
type TaskPost = { kind: 'notice'; event: string; activation: string }
type Payload = { session: string; text: string } & (Reply | TopicPost | TaskPost)
export type Pending = Payload & {
  id: string
  scope: string
  uuid: string
  created: number
  part: number
  parts?: string[]
  failures: number
  attemptedPart?: number
  next?: number
}
export type PendingReply = Extract<Pending, { kind: 'reply' }>
export type PendingPost = Extract<Pending, { kind: 'topic' }>
type Result = 'sent' | 'skipped' | 'failed' | 'unknown' | 'suspended'
const lifetime = 600000
const delays = [1000, 3000, 10000, 30000, 60000]

// Both resolved SDK responses and rejected HTTP responses may carry flow control codes.
export function rateLimited(code: unknown) {
  return code === 230020 || code === 99991400
}
export function transient(error: unknown) {
  const e = error as {
    code?: string
    message?: string
    response?: { status?: number; data?: { code?: number } }
  }
  const status = e?.response?.status
  return (
    rateLimited(e?.response?.data?.code) ||
    rateLimited(e?.code) ||
    status === 429 ||
    status === 408 ||
    (status !== undefined && status >= 500 && status < 600) ||
    [
      'ECONNREFUSED',
      'ECONNRESET',
      'ETIMEDOUT',
      'ECONNABORTED',
      'EAI_AGAIN',
      'ENOTFOUND',
      'EPIPE',
      'ERR_NETWORK',
    ].includes(e?.code ?? '') ||
    /^(?:timeout|socket hang up|network error|timeout of \d+ms exceeded)$/i.test(e?.message ?? '')
  )
}

// Bound one network call, never the entire multi-part message. No late response
// may advance the cursor or issue a subsequent send.
export async function bounded<T>(task: Promise<T>, signal?: AbortSignal, timeoutMs = 20000) {
  let timer: NodeJS.Timeout | undefined
  let stop: () => void
  const timeout = new Promise<never>((_, reject) => {
    stop = () => reject(new Error('timeout'))
    timer = setTimeout(stop, timeoutMs)
    timer.unref()
    signal?.addEventListener('abort', stop, { once: true })
    if (signal?.aborted) stop()
  })
  try {
    return await Promise.race([task, timeout])
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop!)
  }
}

export type Cursor = {
  id: string
  part: number
  plan?: (create: () => string[]) => string[]
  uuid: (index: number) => string
  confirm: (index: number) => void
  signal: AbortSignal
}

// Scheduling stays in the existing per-destination chains. A row is written
// before the first attempt and removed together with its final delivery status.
export class FeishuOutbox {
  private store: Store
  private online: () => boolean
  readonly scope: () => string | undefined
  private controller = new AbortController()
  private sleepers = new Set<() => void>()
  constructor(store: Store, scope: () => string | undefined, online: () => boolean) {
    this.store = store
    this.scope = scope
    this.online = online
  }
  get closed() {
    return this.controller.signal.aborted
  }
  wake() {
    for (const resume of [...this.sleepers]) resume()
  }
  close() {
    this.controller.abort()
    this.wake()
  }
  private wait(ms: number) {
    return new Promise<void>((resolve) => {
      const resume = () => {
        clearTimeout(timer)
        this.sleepers.delete(resume)
        resolve()
      }
      const timer = setTimeout(resume, ms)
      timer.unref()
      this.sleepers.add(resume)
    })
  }
  enqueue<T extends Payload>(payload: T, id: string = randomUUID()) {
    const scope = this.scope()
    if (!scope || this.closed) return
    const job = { ...payload, id, scope, uuid: randomUUID(), created: Date.now(), part: 0, failures: 0 }
    this.store.outbox.put(job)
    return job
  }
  pending() {
    return this.store.db
      .prepare('SELECT json FROM feishu_outbox ORDER BY rowid')
      .all()
      .map((r) => JSON.parse(String(r.json)) as Pending)
  }
  save(job: Pending) {
    // UPDATE preserves insertion order across restarts, unlike INSERT OR REPLACE.
    this.store.db.prepare('UPDATE feishu_outbox SET json=? WHERE id=?').run(JSON.stringify(job), job.id)
  }
  finish(job: Pending, state: DeliveryState) {
    this.store.transaction(() => {
      if (!this.store.outbox.get(job.id)) return
      if (job.kind === 'reply') {
        this.store.delivery(job.session, job.id, state)
        if (job.dispatchId && job.dispatchBinding)
          this.store.db
            .prepare(
              `UPDATE runtime_private_tasks
         SET json=json_set(json,'$.delivery',?,'$.deliveryAt',?)
         WHERE id=? AND json_extract(json,'$.inbox')=? AND json_extract(json,'$.binding')=?
         AND json_extract(json,'$.delivery')='sending'`,
            )
            .run(state, Date.now(), job.dispatchId, job.session, job.dispatchBinding)
      }
      if (job.kind !== 'reply' || (job.owner === 'admin' && !job.to.group)) {
        const name = job.kind === 'topic' ? '编程话题' : job.kind === 'notice' ? '任务提醒' : '本人私聊'
        report(
          { store: this.store },
          name + ' · ' + job.session.slice(0, 8),
          state === 'sent'
            ? '已送达'
            : state === 'skipped'
              ? '已取消'
              : state === 'failed'
                ? '投递失败，请核对原会话'
                : '送达未确认，请核对原会话',
        )
      }
      this.store.outbox.delete(job.id)
    })
  }
  async run(
    job: Pending,
    valid: () => boolean,
    send: (cursor: Cursor, guard: () => void) => Promise<void>,
    waiting: () => void,
  ): Promise<Result> {
    const deadline = job.created + lifetime
    const allowed = () => !this.closed && this.scope() === job.scope && valid()
    let reported = false
    const guard = () => {
      if (!allowed() || Date.now() >= deadline || !this.online()) throw Error('投递条件已变化')
    }
    while (!this.closed) {
      if (!allowed()) return 'skipped'
      const now = Date.now()
      const pendingPart = job.attemptedPart === job.part
      const pendingEdit = job.kind === 'reply' && job.part === 0 && job.card?.attempted
      if (now >= deadline || job.failures > delays.length)
        return job.failures || pendingPart || pendingEdit ? 'unknown' : 'failed'
      const wait = this.online() ? (job.next ?? 0) - now : deadline - now
      if (wait > 0) {
        if (!reported) {
          waiting()
          reported = true
        }
        await this.wait(Math.min(wait, deadline - now))
        continue
      }
      let active = true
      const current = () => {
        if (!active) throw Error('本次投递已结束')
        guard()
      }
      try {
        await send(
          {
            id: job.id,
            signal: this.controller.signal,
            part: job.part,
            // The first UUID checkpoint also saves the exact rendered sequence.
            plan: (create) => (job.parts ??= create()),
            uuid: (i) => {
              current()
              if (i !== job.part) throw Error('消息分段已变化')
              job.attemptedPart = i
              this.save(job)
              return job.uuid + '-' + i
            },
            confirm: (i) => {
              // An HTTP receipt remains valid if the inbound socket went offline during the send.
              if (!active || !allowed() || i !== job.part) throw Error('投递回执已过期')
              delete job.attemptedPart
              job.part = i + 1
              this.save(job)
            },
          },
          current,
        )
        return this.closed ? 'suspended' : 'sent'
      } catch (error) {
        if (this.closed) return 'suspended'
        if (!allowed()) return 'skipped'
        if (this.online() && !transient(error)) {
          // A later rejection cannot disprove delivery of a timed-out edit.
          return (pendingEdit && job.part === 0) || (pendingPart && job.part === job.attemptedPart)
            ? 'unknown'
            : 'failed'
        }
        job.next = Date.now() + (delays[job.failures++] ?? 0)
        this.save(job)
      } finally {
        active = false
      }
    }
    return 'suspended'
  }
}
