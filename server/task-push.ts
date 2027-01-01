import { brand } from '../shared.ts'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { Member } from '../shared.ts'
import { bounded, type Pending } from './feishu-outbox.ts'
import { ensure, type Hub } from './hub.ts'
import { hideLocalPaths } from './assistant-paths.ts'
import { safeInput } from './memory-records.ts'
import { shareableText } from './runtime/steps.ts'
import { hash, profile } from './store.ts'
import type { TaskNotice } from './task-notices.ts'
import { turnAnswer } from './work.ts'
import { turnUsage } from './work-progress.ts'
import { markdownExcerpt } from './feishu-markdown.ts'

const settings = z.strictObject({
  mode: z.enum(['off', 'attention', 'all']),
  revision: z.string().length(64),
})
type Event = TaskNotice & { turn?: string; progress?: boolean }
type Job = Extract<Pending, { kind: 'notice' }>
const windowMs = 10 * 60_000

// Private owner channel only. The browser never chooses a recipient or provides message text.
function destination(hub: Hub) {
  const user = hub.store.accounts.get('admin')
  const target = user?.ids.feishu
  const bot = hub.platformBots.feishu && hub.store.bots.get(hub.platformBots.feishu)
  const scope = hub.outbox?.scope()
  if (
    !user?.enabled ||
    user.role !== 'admin' ||
    hub.demo ||
    !target ||
    !bot ||
    !bot.enabled ||
    bot.backend !== 'personal' ||
    (bot.policy && bot.policy !== 'auto') ||
    !scope
  )
    return
  return { target, binding: hash(JSON.stringify([target, bot.id, scope])) }
}

function render(hub: Hub, item: Event) {
  const lines = [brand.name + ' · ' + item.label, hideLocalPaths(item.title, hub.personalRoots)]
  let excerpt: string | undefined
  if (
    item.turn &&
    item.target &&
    item.kind !== 'failed' &&
    turnUsage(hub.store, item.target, item.turn).state === 'done'
  ) {
    const answer = turnAnswer(hub.store, { target: item.target, turn: item.turn }, true)
    const flat = answer?.replace(/\s+/g, ' ').trim()
    if (
      answer &&
      flat &&
      safeInput(flat) &&
      shareableText('任务结果', flat) &&
      shareableText('任务结果', answer)
    ) {
      const safe = hideLocalPaths(answer, hub.personalRoots)
      try {
        excerpt = markdownExcerpt(safe, 320, '…')
      } catch {
        excerpt = safe.slice(0, 320).replace(/[\uD800-\uDBFF]$/, '') + (safe.length > 320 ? '…' : '')
      }
    } else lines.push('', '结果中有无法安全展示的内容，已隐藏。')
  }
  if (!item.progress && item.kind !== 'done') lines.push('', '请打开工作台的「任务提醒」处理。')
  if (excerpt) lines.push('', '结果摘录')
  return { text: lines.join('\n'), excerpt }
}

export function registerTaskPush(
  app: FastifyInstance,
  hub: Hub,
  check: (req: FastifyRequest) => Member,
  project: (user: Member, since: number) => Event[],
) {
  const { store } = hub
  function status() {
    const push = store.accounts.get('admin')?.taskInbox?.push
    const dest = destination(hub)
    const current = push && push.binding === dest?.binding ? push : undefined
    return {
      available: !!dest,
      mode: current?.mode ?? ('off' as const),
      changed: !!push && !current,
      revision: hash(JSON.stringify([dest?.binding, push?.activation])),
      last: current?.last,
    }
  }
  app.post('/api/task-notices/feishu', async (req) => {
    const user = check(req)
    ensure(user.id === 'admin' && user.role === 'admin', '仅限本人管理', 403)
    const { mode, revision } = settings.parse(req.body)
    ensure(status().revision === revision, '通知或绑定已变化，请重新打开任务提醒', 409)
    const owner = store.accounts.get('admin')!
    const inbox = owner.taskInbox!
    if (mode === 'off') delete inbox.push
    else {
      const dest = destination(hub)
      ensure(dest, '请先为本人绑定飞书并启用自动回复的个人助手')
      inbox.push = {
        mode,
        binding: dest.binding,
        activation: randomUUID(),
        since: Date.now() + 1,
        sent: {},
      }
    }
    store.accounts.put(owner)
    hub.outbox?.wake()
    store.signalTasks()
    return status()
  })
  const pending = new Set<string>()
  let closed = false
  function eligible() {
    const owner = store.accounts.get('admin')
    const push = owner?.taskInbox?.push
    if (!owner || !push || push.binding !== destination(hub)?.binding) return
    const since = Math.max(push.since, Date.now() - windowMs)
    const items = project(profile(owner), since).filter(
      (i) => i.at >= since && (push.mode === 'all' || (!i.progress && i.kind !== 'done')),
    )
    return { owner, push, items, since }
  }

  // Re-evaluate on retry. A question already answered on the web or an obsolete
  // checkpoint must disappear. Keep only stable event identifiers on disk.
  async function deliver(job: Job) {
    const outbox = hub.outbox!
    const current = () => {
      const dest = destination(hub)
      const config = store.accounts.get('admin')?.taskInbox?.push
      return dest && config?.activation === job.activation && config.binding === dest.binding
        ? dest
        : undefined
    }
    let stale = false
    const state = await outbox.run(
      job,
      () => !closed && !stale && !!current(),
      async (cursor, guard) => {
        if (cursor.part) return
        const item = eligible()?.items.find((i) => i.id === job.event && i.target === job.session)
        if (!item) {
          stale = true
          throw Error('任务状态已变化')
        }
        const send = hub.topicPort?.('feishu')?.ownerReport
        const dest = current()
        guard()
        if (!send || !dest) throw Error('本人私聊不可用')
        const { text, excerpt } = render(hub, item)
        await bounded(send(dest.target, text, cursor.uuid(0), excerpt), cursor.signal)
        cursor.confirm(0)
      },
      () => {},
    )
    if (state === 'suspended' || outbox.closed || closed) return
    outbox.finish(job, state)
    const owner = store.accounts.get('admin')!
    const push = owner.taskInbox?.push
    if (push?.activation === job.activation && state !== 'skipped') {
      push.last = { state, at: Date.now() }
      store.accounts.put(owner)
      store.signalTasks()
    }
  }
  let chain = Promise.resolve()
  function queue(job: Job) {
    if (pending.has(job.id)) return
    pending.add(job.id)
    chain = chain
      .then(async () => {
        if (!closed) await deliver(job)
      })
      .catch(() => app.log.error('任务私聊提醒投递异常'))
      .finally(() => {
        pending.delete(job.id)
      })
  }
  function wake() {
    if (closed || !hub.outbox || hub.outbox.closed) return
    try {
      const batch = eligible()
      if (!batch) return
      const { owner, push, items, since } = batch
      const events = items.filter((i) => i.target && !push.sent[i.id]).sort((a, b) => a.at - b.at)
      if (!events.length) return
      const jobs: Job[] = []
      store.transaction(() => {
        for (const [id, at] of Object.entries(push.sent)) if (at < since) delete push.sent[id]
        for (const event of events) {
          const job = hub.outbox!.enqueue({
            kind: 'notice',
            session: event.target!,
            text: '',
            event: event.id,
            activation: push.activation,
          })
          if (job) {
            jobs.push(job)
            push.sent[event.id] = event.at
          }
        }
        store.accounts.put(owner)
      })
      jobs.forEach(queue)
    } catch {
      app.log.error('任务私聊提醒生成异常')
    }
  }
  app.addHook('onReady', async () => {
    if (hub.demo) return
    store.taskListeners.add(wake)
    for (const job of hub.outbox?.pending() ?? []) if (job.kind === 'notice') queue(job)
    wake()
  })
  app.addHook('preClose', async () => {
    closed = true
    store.taskListeners.delete(wake)
    hub.outbox?.wake()
  })
  return status
}
export type TaskDelivery = ReturnType<ReturnType<typeof registerTaskPush>>
