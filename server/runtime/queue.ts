import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { queueLimit } from '../../shared.ts'
import type { FollowUp, FollowUpQueue, Platform } from '../../shared.ts'
import { ensure } from '../hub.ts'
import { Records } from '../store.ts'
import type { Store } from '../store.ts'

const uuid = z.string().uuid()
const base = { op: z.literal('queue'), id: uuid, revision: uuid }
export const queueRequest = z.discriminatedUnion('action', [
  z.strictObject({ ...base, action: z.literal('pause') }),
  z.strictObject({ ...base, action: z.literal('resume') }),
  z.strictObject({ ...base, action: z.literal('remove'), item: uuid }),
  z.strictObject({ ...base, action: z.literal('first'), item: uuid }),
  z.strictObject({
    ...base,
    action: z.literal('steer'),
    item: uuid,
    turn: uuid,
    fullAccess: z.literal(true).optional(),
  }),
  z.strictObject({
    ...base,
    action: z.literal('force'),
    item: uuid,
    interrupt: uuid.nullable(),
    fullAccess: z.literal(true).optional(),
  }),
  z.strictObject({
    ...base,
    action: z.literal('edit'),
    item: uuid,
    text: z.string().trim().min(1).max(32000),
  }),
])
type State = FollowUpQueue & { id: string }
type Check = (() => void) & { ticket?: string }
export type ForceRequest = Extract<z.infer<typeof queueRequest>, { action: 'force' }>
export type SteerRequest = Extract<z.infer<typeof queueRequest>, { action: 'steer' }>
export type Selection = { item: FollowUp; revision: string; check: Check; manual?: boolean }

// Keep pending work separate from both the native transcript and the running
// turn's session snapshot. Checks are in memory only and never survive restart.
export class FollowUps {
  private rows: Records<State>
  private checks = new Map<string, Check>()
  constructor(store: Store) {
    this.rows = new Records(store.db, 'runtime_queues')
    for (const q of this.rows.all()) {
      if (q.steering) {
        if (q.steering.state === 'waiting') delete q.steering
        else q.steering.state = 'unknown'
        this.save({ ...q, paused: '服务已重启，请检查后继续' })
      } else this.pause(q.id, '服务已重启，请检查后继续')
    }
  }
  get(id: string) {
    return this.rows.get(id)
  }
  // The workbench polls its session list. Read counts in one query without
  // loading every pending prompt into the JavaScript process.
  summaries() {
    const rows = this.rows.db
      .prepare(
        "SELECT id, json_array_length(json, '$.items') AS count, json_type(json, '$.paused') IS NOT NULL AS paused FROM runtime_queues",
      )
      .all()
    return new Map(
      rows.map((row) => [String(row.id), { queuedCount: Number(row.count), queuePaused: !!row.paused }]),
    )
  }
  private save(q: State) {
    if (q.items.length) this.rows.put({ ...q, revision: randomUUID() })
    else this.rows.delete(q.id)
  }
  add(
    id: string,
    text: string,
    check: Check,
    source?: Platform,
    imageIds?: string[],
    imageTopic?: string,
    zone?: string,
  ) {
    const q: State = this.get(id) ?? { id, revision: '', items: [] }
    ensure(q.items.length < queueLimit, '队列已满，请先处理已有消息', 409)
    ensure(text.length <= 32000, '单条排队消息不能超过 32000 字', 413)
    const item = { id: randomUUID(), text, time: Date.now(), source, imageIds, imageTopic, zone }
    q.items.push(item)
    this.save(q)
    this.checks.set(item.id, check)
    return { ok: true, queued: q.items.length, item: item.id, paused: !!q.paused }
  }
  pause(id: string, reason: string, refresh = false) {
    const q = this.get(id)
    if (!q || (q.paused && !refresh)) return
    this.save({ ...q, paused: reason })
    for (const item of q.items) this.checks.delete(item.id)
  }
  // A command referring to the old head must never mutate the next one.
  change(
    a: Exclude<z.infer<typeof queueRequest>, ForceRequest | SteerRequest>,
    check: Check,
    source?: Platform,
  ) {
    const q = this.get(a.id)
    ensure(q && q.revision === a.revision, '队列已变化，请核对最新消息', 409)
    if (a.action === 'pause') {
      this.pause(a.id, '已手动暂停')
      return
    }
    if (a.action === 'resume') {
      ensure(!q.steering, '请先核对正在插入的消息', 409)
      ensure(q.paused, '队列正在运行', 409)
      ensure(!source || q.items.every((x) => x.source === source), '请在工作台核对来自其他入口的消息', 403)
      delete q.paused
      for (const item of q.items) this.checks.set(item.id, check)
    } else {
      const i = q.items.findIndex((x) => x.id === a.item)
      const item = q.items[i]
      ensure(item, '该消息已开始执行或已移除', 409)
      ensure(!source || item.source === source, '请在原入口操作这条消息', 403)
      if (q.steering?.item === item.id) {
        ensure(a.action === 'remove' && q.steering.state !== 'sending', '消息正在插入，请先核对状态', 409)
        delete q.steering
      }
      if (a.action === 'remove') {
        q.items.splice(i, 1)
        this.checks.delete(item.id)
      } else if (a.action === 'first') {
        q.items.splice(i, 1)
        q.items.unshift(item)
      } else {
        ensure(!item.source, '私聊消息请撤回后重新提交', 403)
        item.text = a.text
        this.checks.set(item.id, check)
      }
    }
    this.save(q)
  }
  revoke(id: string, source: Platform) {
    const q = this.get(id)
    if (!q?.items.some((item) => item.source === source)) return
    for (const item of q.items) if (item.source === source) this.checks.delete(item.id)
    if (q.steering && q.items.some((item) => item.id === q.steering?.item && item.source === source))
      delete q.steering
    this.save({ ...q, items: q.items.filter((item) => item.source !== source) })
  }
  select(a: ForceRequest | SteerRequest) {
    const q = this.get(a.id)
    ensure(q && q.revision === a.revision, '队列已变化，请核对最新消息', 409)
    ensure(!q.steering, '请先核对正在插入的消息', 409)
    const item = q.items.find((i) => i.id === a.item)
    ensure(item, '该消息已开始执行或已移除', 409)
    return { item, paused: q.paused }
  }
  reserve(a: SteerRequest) {
    const q = this.get(a.id)
    ensure(q && q.revision === a.revision && !q.steering, '队列已变化，请核对最新消息', 409)
    this.save({ ...q, steering: { item: a.item, state: 'waiting' } })
  }
  sending(id: string, item: string) {
    const q = this.get(id)
    ensure(q && q.steering?.item === item && q.steering.state === 'waiting', '排队消息已变化', 409)
    q.steering.state = 'sending'
    this.save(q)
  }
  // New arrivals may have changed the queue revision while the CLI was deciding.
  // Only this reserved item is immutable. Never remove the new head by position.
  settle(id: string, item: string, result: 'accepted' | 'unknown' | 'rejected' | 'unused') {
    const q = this.get(id)
    if (!q || q.steering?.item !== item) return
    if (result === 'unknown') q.steering.state = 'unknown'
    else delete q.steering
    if (result === 'accepted') {
      q.items = q.items.filter((row) => row.id !== item)
      this.checks.delete(item)
    } else {
      q.paused =
        result === 'unknown'
          ? '未收到追加回执，请核对原生记录，避免重复执行'
          : result === 'unused'
            ? '本轮没有可追加的工具步骤，消息仍在队列中'
            : '本轮未接受追加，请核对后继续'
      for (const row of q.items) this.checks.delete(row.id)
    }
    this.save(q)
  }
  ready(id: string): Selection | undefined {
    const q = this.get(id)
    if (!q || q.paused || q.steering) return
    const item = q.items[0]
    // The queue revision is checked immediately before dispatch. Keep the
    // original authorization callback valid after consume removes its entry.
    const authorize = this.checks.get(item.id)
    const check = () => {
      ensure(authorize, '请重新确认排队消息', 409)
      authorize()
    }
    return { item, revision: q.revision, check: Object.assign(check, { ticket: authorize?.ticket }) }
  }
  // Called inside the same SQLite transaction as the new user message.
  consume(id: string, { item, revision, manual }: Selection) {
    const q = this.get(id)
    ensure(q && q.revision === revision, '队列已变化', 409)
    const i = q.items.findIndex((row) => row.id === item.id)
    ensure(manual ? q.paused && i >= 0 : !q.paused && i === 0, '队列已变化', 409)
    q.items.splice(i, 1)
    this.save(q)
    this.checks.delete(item.id)
  }
}
