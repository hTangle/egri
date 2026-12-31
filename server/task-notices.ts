import { PassThrough } from 'node:stream'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { scheduleStates, type Member, type Schedule } from '../shared.ts'
import { ensure, type Hub } from './hub.ts'
import { safeFact } from './memory-records.ts'
import { registerTaskPush } from './task-push.ts'
import { hash } from './store.ts'
import { listTasks } from './task-center.ts'
import { turnUsage } from './work-progress.ts'
import type { Runtime } from './runtime/manager.ts'

export type TaskNotice = {
  id: string
  kind: 'attention' | 'failed' | 'done'
  at: number
  read: boolean
  remindAt?: number
  again?: boolean
  label: string
  title: string
  target?: string
  row?: string
}
function sessionName(s: { title: string; agent: string; id: string }) {
  const name = s.title && safeFact(s.title) ? s.title : '开发会话 #' + s.id.slice(0, 8)
  return s.agent + ' · ' + name
}
const defaultFollow = 60
const retention = 30 * 86400000
const seen = z.strictObject({
  ids: z
    .array(z.string().regex(/^[a-f0-9]{32}$/))
    .min(1)
    .max(500),
})
const checkpoints = {
  verify: '开发已结束，请验证',
  confirm: '验证已结束，请核对结果',
  reply: '验证已通过，请核对回复',
  done: '已回填，任务完成',
  blocked: '任务受阻，请核对结果',
}

// Rebuild from the authorized sources, never copy a conversation or store an
// independent result. A superseded action cannot be approved via this inbox.
function project(hub: Hub, runtime: Runtime, user: Member, pushSince?: number) {
  const { store } = hub
  const inbox = store.accounts.get(user.id)!.taskInbox!
  const since = Math.max(inbox.since, Date.now() - retention, pushSince ?? 0)
  const items: (TaskNotice & { turn?: string; progress?: boolean })[] = []
  function add(
    key: string,
    at: number,
    kind: TaskNotice['kind'],
    label: string,
    title: string,
    link: { row?: string; target?: string; turn?: string; progress?: boolean },
    live = false,
  ) {
    if ((!live || pushSince !== undefined) && at < since) return
    const original = hash(key).slice(0, 32)
    // Project a single local follow-up only while the same authorized checkpoint still exists.
    const due = pushSince === undefined && inbox.read[original] ? inbox.follow?.[original] : undefined
    const again = due !== undefined && due <= Date.now()
    const id = again ? hash('follow/' + original).slice(0, 32) : original
    items.push({
      id,
      at: again ? due : at,
      kind,
      again: again || undefined,
      remindAt: again ? undefined : due,
      label: again ? '仍待处理 · ' + label : label,
      title: safeFact(title) ? title.slice(0, 80) : '请在原会话核对任务',
      read: !!inbox.read[id],
      ...link,
    })
  }
  const snapshot = runtime.index()
  const sessions = new Map(snapshot.sessions.filter((s) => !s.archived).map((s) => [s.id, s]))
  // Only owner web tasks without an existing chat route may leave the workbench.
  const excluded = new Set<string>()
  const eligible = (target?: string) => {
    if (!target || excluded.has(target)) return false
    const s = sessions.get(target)
    return s && !s.links.includes('feishu') && !s.topics?.feishu
  }
  const linked = new Set<string>()
  for (const w of store.work.all()) {
    if (pushSince !== undefined && (w.group || !w.source || store.sessions.get(w.source)?.inbox))
      excluded.add(w.target)
    if (w.turn) linked.add(w.turn)
    for (const r of w.previous ?? []) linked.add(r.turn)
  }
  const schedules = new Map(
    (
      runtime.schedules.command({ op: 'schedule', action: 'list' }) as { schedules: Schedule[] }
    ).schedules.map((t) => [t.id, t]),
  )
  for (const r of listTasks(hub, runtime, user, snapshot, [...schedules.values()])) {
    const { kind, id, title, phase } = r
    const row = kind + '/' + id
    if (pushSince !== undefined) {
      if (!eligible(r.target) || !['work', 'dev', 'schedule'].includes(kind) || r.paused) continue
      if (kind === 'work' && phase === 'running') {
        const w = store.work.get(id)!
        if (w.turn)
          add(
            row + '/start/' + w.turn,
            r.started ?? r.at,
            'attention',
            w.stage === 'verify' ? '正在验证' : '正在开发',
            title,
            { row, target: w.target, progress: true },
          )
      }
    }
    const warning = r.pulse?.warning
    if (warning && !r.paused && r.target && phase === 'running') {
      const turn = sessions.get(r.target)?.runningTurn
      if (turn && (kind === 'work' || (kind === 'dev' && !linked.has(turn))))
        add(
          'idle/' + turn + '/' + warning.at,
          warning.at,
          'attention',
          '长时间没有新进展，请查看任务',
          title,
          { row, target: r.target },
          true,
        )
    }
    if (kind === 'work' && !r.paused && Object.hasOwn(checkpoints, phase)) {
      const w = store.work.get(id)!
      const task =
        w.source && w.task ? store.sessions.get(w.source)?.tasks?.find((t) => t.id === w.task) : undefined
      const at = Math.max(r.at, w.changedAt ?? 0)
      if (at <= Math.max(w.resumedAt ?? 0, task?.resumedAt ?? 0)) continue
      add(
        [row, w.turn, phase, w.changedAt].join('/'),
        at,
        phase === 'blocked' && w.blockerReason !== 'decision'
          ? 'failed'
          : phase === 'done'
            ? 'done'
            : 'attention',
        w.automatic && w.closed && w.returnedAt
          ? '已验证通过，已回复原咨询'
          : w.blockerReason && r.issue
            ? r.issue
            : r.issue
              ? r.issue + '，请核对结果'
              : checkpoints[phase as keyof typeof checkpoints],
        title,
        pushSince === undefined ? { row } : { row, target: w.target, turn: w.turn },
      )
    } else if (kind === 'schedule') {
      for (const run of schedules.get(id)?.history ?? []) {
        if (run.state === 'running') {
          if (pushSince !== undefined)
            add(row + '/start/' + run.planned, run.at, 'attention', '定时任务执行中', title, {
              row,
              target: r.target,
              progress: true,
            })
          continue
        }
        add(
          row + '/' + run.planned,
          run.ended ?? run.at,
          run.state === 'done' ? 'done' : 'failed',
          '定时任务' + scheduleStates[run.state],
          title,
          pushSince === undefined ? { row } : { row, target: r.target, turn: run.turn },
        )
      }
    } else if (kind === 'dispatch' && (phase === 'done' || phase === 'blocked')) {
      add(
        row + '/' + phase,
        r.at,
        phase === 'done' ? 'done' : 'failed',
        phase === 'done' ? '助手派发已完成' : '助手派发未完成',
        title,
        { row },
      )
    } else if (kind === 'assistant' && phase === 'blocked') {
      add(row + '/' + r.at, r.at, 'failed', '个人咨询未完成', title, { row })
    } else if (kind === 'dev' && phase === 'paused' && r.ended) {
      add(row + '/queue/' + r.ended, r.ended, 'attention', '执行队列暂停，请查看', title, { target: id })
    }
  }
  // Check the actual live request, including questions opened before upgrade.
  for (const s of sessions.values()) {
    if (pushSince !== undefined) {
      if (!eligible(s.id) || !s.runningTurn) continue
      const call = store.db
        .prepare('SELECT source, started FROM calls WHERE session=? AND job=?')
        .get(s.id, s.runningTurn)
      if (!call || !['网页开发', '跨设备', '定时任务'].includes(String(call.source))) continue
      if (!s.pending && !s.awaitingAnswer && !linked.has(s.runningTurn) && call.source !== '定时任务')
        add(
          'dev/start/' + s.runningTurn,
          Number(call.started),
          'attention',
          '开发任务执行中',
          sessionName(s),
          { target: s.id, progress: true },
        )
    }
    if (!s.pending && !s.awaitingAnswer) continue
    for (const a of runtime.approvals(s.id)) {
      const opened = store.db
        .prepare('SELECT created FROM runtime_approval_audit WHERE request=? AND session=?')
        .get(a.id, s.id)
      add(
        'approval/' + s.id + '/' + a.id,
        Number(opened?.created ?? s.updated),
        'attention',
        a.questions ? '需要你回答问题' : '需要你审批',
        sessionName(s),
        { target: s.id },
        true,
      )
    }
  }
  // Queued turns can finish before a tab reconnects. Include every invocation,
  // folding compression retries and excluding handoffs with their own lifecycle.
  for (const call of store.db
    .prepare(
      `
    SELECT session,job,state,ended,reason,source FROM calls WHERE scope='dev'
    AND source IN ('网页开发','跨设备','飞书话题') AND ended IS NOT NULL
    AND (ended>=? OR reason IN ('compact','resume'))`,
    )
    .all(since)) {
    const target = String(call.session),
      job = String(call.job)
    const s = sessions.get(target)
    if (!s || linked.has(job)) continue
    if (pushSince !== undefined && (call.source === '飞书话题' || !eligible(target))) continue
    const result =
      call.reason === 'compact' || call.reason === 'resume' ? turnUsage(store, target, job) : call
    if (!result.ended || result.state === 'running' || s.runningTurn === job) continue
    const done = result.state === 'done'
    add(
      'dev/' + job + '/' + result.state,
      Number(result.ended),
      done ? 'done' : 'failed',
      done
        ? '开发轮次已完成'
        : call.reason === 'idle'
          ? '无进展超时，请核对结果'
          : result.state === 'interrupted'
            ? '开发轮次已中断'
            : '开发轮次未完成',
      sessionName(s),
      pushSince === undefined ? { target } : { target, turn: job },
    )
  }
  return items.sort((a, b) => Number(a.read) - Number(b.read) || b.at - a.at)
}

export function registerTaskNotices(
  app: FastifyInstance,
  hub: Hub,
  runtime: Runtime,
  owner: (req: FastifyRequest) => Member,
) {
  const { store } = hub
  const admin = store.accounts.get('admin')!
  if (!admin.taskInbox && !hub.demo)
    store.accounts.put({ ...admin, taskInbox: { since: Date.now(), read: {} } })
  function check(req: FastifyRequest) {
    ensure(!hub.demo, '演示环境不可用', 403)
    return owner(req)
  }
  const delivery = registerTaskPush(app, hub, check, (user, since) => project(hub, runtime, user, since))
  app.get('/api/task-notices', async (req, reply) => {
    const user = check(req)
    reply.header('Cache-Control', 'private, no-store')
    return {
      items: project(hub, runtime, user),
      delivery: delivery(),
      followMinutes: store.accounts.get(user.id)!.taskInbox!.followMinutes ?? defaultFollow,
      serverNow: Date.now(),
    }
  })
  app.post('/api/task-notices/follow', async (req) => {
    const user = check(req)
    const { minutes } = z
      .strictObject({ minutes: z.union([z.literal(0), z.literal(15), z.literal(60), z.literal(240)]) })
      .parse(req.body)
    const account = store.accounts.get(user.id)!
    const inbox = account.taskInbox!
    if ((inbox.followMinutes ?? defaultFollow) !== minutes) {
      inbox.followMinutes = minutes
      delete inbox.follow
      store.accounts.put(account)
      store.signalTasks()
    }
    return { ok: true }
  })
  app.post('/api/task-notices', async (req) => {
    const user = check(req)
    const ids = new Set(seen.parse(req.body).ids)
    const account = store.accounts.get(user.id)!
    const inbox = account.taskInbox!
    const now = Date.now()
    for (const [id, at] of Object.entries(inbox.read))
      if (at < now - retention) {
        delete inbox.read[id]
        delete inbox.follow?.[id]
      }
    const minutes = inbox.followMinutes ?? defaultFollow
    for (const item of project(hub, runtime, user))
      if (ids.has(item.id) && !item.read) {
        inbox.read[item.id] = now
        if (minutes && !item.again && !item.target && item.row?.startsWith('work/') && item.kind !== 'done')
          (inbox.follow ??= {})[item.id] = now + minutes * 60000
      }
    store.accounts.put(account)
    store.signalTasks()
    return { ok: true }
  })
  const streams = new Set<PassThrough>()
  app.addHook('preClose', async () => {
    for (const stream of streams) stream.end()
  })
  app.get('/api/task-notices/events', async (req, res) => {
    check(req)
    const body = new PassThrough()
    streams.add(body)
    function write(payload: string) {
      try {
        check(req)
        if (!body.write(payload + '\n\n')) body.destroy()
      } catch {
        body.destroy()
      }
    }
    const refresh = () => write('data: refresh')
    store.taskListeners.add(refresh)
    const heartbeat = setInterval(() => write(': heartbeat'), 20000)
    body.once('close', () => {
      clearInterval(heartbeat)
      streams.delete(body)
      store.taskListeners.delete(refresh)
    })
    res.raw.once('close', () => body.destroy())
    refresh()
    return res.header('Content-Type', 'text/event-stream').header('X-Accel-Buffering', 'no').send(body)
  })
}
