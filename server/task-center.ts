import { timingLabel, scheduleStates, type Member, type RemoteSession, type Schedule } from '../shared.ts'
import type { Hub } from './hub.ts'
import type { Runtime } from './runtime/manager.ts'
import { available } from './work.ts'
import { turnUsage, workProgress, nextStep, type Phase } from './work-progress.ts'
import { memoryFlag } from './task-memory.ts'
import { credential } from './runtime/steps.ts'

export type TaskRow = {
  id: string
  kind: 'work' | 'todo' | 'dispatch' | 'schedule' | 'dev' | 'assistant'
  title: string
  phase: Phase
  step?: string
  schedule?: { timing: Schedule['timing']; last?: keyof typeof scheduleStates }
  queue?: { count: number; paused?: boolean }
  paused?: boolean
  remembered?: boolean
  target?: string
  source?: string
  task?: string
  agent?: string
  at: number
  started?: number
  ended?: number
  tokens?: number
  partial?: boolean
  next?: number
  epoch?: string
  acceptance?: string
  pulse?: ReturnType<Runtime['taskPulse']>
  recovery?: ReturnType<Runtime['taskRecovery']>
  issue?: string
}

const waiting = (t?: RemoteSession) => !!(t?.pending || t?.awaitingAnswer)
const outcome = (state: string): Phase =>
  state === 'done' ? 'done' : state === 'running' ? 'running' : 'blocked'

// A read projection only. Execution ownership stays with the runtime, scheduler
// and assistant. In particular opening this page cannot resume a stopped turn.
export function listTasks(
  hub: Hub,
  runtime: Runtime,
  user: Member,
  snapshot = runtime.index(),
  schedules = (runtime.schedules.command({ op: 'schedule', action: 'list' }) as { schedules: Schedule[] })
    .schedules,
) {
  const { store } = hub
  const targets = new Map(snapshot.sessions.filter((t) => !t.archived).map((t) => [t.id, t]))
  const ids = new Set(targets.keys())
  const sources = new Set<string>()
  const linked = new Set<string>(),
    turns = new Set<string>(),
    privateTargets = new Set<string>()
  const rows: TaskRow[] = []
  for (const w of store.work.all()) {
    const t = targets.get(w.target)
    if (!t || !available(store, w)) continue
    const s = w.source ? store.sessions.get(w.source) : undefined
    if (s && !hub.canRead(user, s)) continue
    const task = s?.tasks?.find((r) => r.id === w.task)
    if (s && task) {
      if (w.state === 'removed' && !w.previous?.length) continue
      if (!w.closed || task.done) linked.add(s.id + '/' + task.id)
    }
    const p = workProgress(store, w)
    for (const r of p.rounds) turns.add(r.turn)
    const phase = w.turn && t.runningTurn === w.turn && waiting(t) ? 'pending' : p.phase
    const tokens = p.rounds.flatMap((r) => (r.tokens == null ? [] : [r.tokens]))
    rows.push({
      id: w.id,
      kind: 'work',
      title: task?.title ?? (w.group ? '群写入申请' : t.title),
      task: w.task,
      acceptance: task?.acceptance,
      step: p.step,
      source: w.source,
      target: w.target,
      agent: t.agent,
      phase,
      paused: !w.closed && p.paused,
      pulse:
        (phase === 'running' || phase === 'pending') && w.turn
          ? runtime.taskPulse(w.target, w.turn)
          : undefined,
      recovery: phase === 'blocked' && w.turn ? runtime.taskRecovery(w.target, w.turn) : undefined,
      issue:
        p.issue ??
        (w.blocker && w.turn && !p.rounds.at(-1)?.issue
          ? '需要你决定下一步'
          : w.verification === 'failed'
            ? '验证未通过'
            : w.turn
              ? p.rounds.at(-1)?.issue
              : undefined),
      remembered: memoryFlag(hub, s, task),
      at: p.at,
      started: p.rounds.at(-1)?.started,
      ended: p.rounds.at(-1)?.ended,
      tokens: tokens.length ? tokens.reduce((a, b) => a + b, 0) : undefined,
      partial: p.rounds.some((r) => r.partial || r.tokens == null),
    })
  }
  for (const s of store.sessions.all()) {
    if (
      !s.bot ||
      s.owner !== user.id ||
      s.archived ||
      s.groupRoom ||
      s.groupOrigin ||
      s.links.some((l) => l.group) ||
      !store.bots.get(s.bot)?.enabled ||
      !hub.canRead(user, s)
    )
      continue
    sources.add(s.id)
    for (const task of s.tasks ?? []) {
      if (linked.has(s.id + '/' + task.id)) continue
      if (
        task.origin &&
        !store.db
          .prepare(
            `SELECT 1 FROM messages WHERE session=? AND json_extract(json,'$.id')=? AND seq NOT IN (SELECT seq FROM team_retired) AND coalesce(json_extract(json,'$.codeVersion'),'')=?`,
          )
          .get(s.id, task.origin, s.codeVersion ?? '')
      )
        continue
      rows.push({
        id: task.id,
        task: task.id,
        kind: 'todo',
        epoch: s.codeVersion,
        acceptance: task.acceptance,
        title: task.title,
        phase: task.done ? 'done' : 'todo',
        paused: !task.done && task.paused,
        remembered: memoryFlag(hub, s, task),
        source: s.id,
        at: task.updated ?? s.updated,
      })
    }
    if (!s.scheduleId && (s.job || s.status === 'failed'))
      rows.push({
        kind: 'assistant',
        id: s.id,
        title: s.title,
        source: s.id,
        phase: s.job ? 'running' : 'blocked',
        at: s.updated,
      })
    if (s.inbox !== 'feishu') continue
    for (const item of hub.native?.dispatches.history(s.id, undefined, ids) ?? []) {
      const t = targets.get(item.target)
      if (!t) continue
      privateTargets.add(t.id)
      rows.push({
        id: item.id,
        kind: 'dispatch',
        title: item.title,
        phase: waiting(t) ? 'pending' : outcome(item.state),
        pulse:
          item.state === 'running' && t.runningTurn ? runtime.taskPulse(t.id, t.runningTurn) : undefined,
        target: t.id,
        source: s.id,
        agent: t.agent,
        at: Math.max(item.created, t.updated),
      })
    }
  }
  for (const task of schedules) {
    const source = task.session.startsWith('private:') ? task.session.slice(8) : undefined
    const t = targets.get(task.session)
    if (source) {
      if (!sources.has(source)) continue
      try {
        if (runtime.schedules.privateChat?.binding(task.session) !== task.binding) continue
      } catch {
        continue
      }
    } else if (!t) continue
    const last = task.history[0]
    if (last?.turn) turns.add(last.turn)
    const phase =
      last?.state === 'running'
        ? waiting(t)
          ? 'pending'
          : 'running'
        : task.status === 'paused'
          ? 'paused'
          : last && last.state !== 'done'
            ? 'blocked'
            : task.status === 'completed'
              ? 'done'
              : 'planned'
    rows.push({
      id: task.id,
      kind: 'schedule',
      pulse: t && last?.state === 'running' && last.turn ? runtime.taskPulse(t.id, last.turn) : undefined,
      title: task.text,
      source,
      target: t?.id,
      phase,
      step:
        timingLabel(task.timing) +
        ' · ' +
        task.timing.zone +
        (last ? ' · 上次' + scheduleStates[last.state] : ''),
      schedule: { timing: task.timing, last: last?.state },
      agent: t?.agent,
      at: last?.at ?? 0,
      next: task.next,
    })
  }
  // Read the indexed development slice once, even with many registered sessions.
  const latest = new Map(
    store.db
      .prepare(
        `
    SELECT session,job,source FROM (
      SELECT session,job,source,row_number() OVER(PARTITION BY session ORDER BY started DESC,rowid DESC) AS position
      FROM calls WHERE scope='dev' AND source NOT IN ('恢复续接','压缩恢复')
    ) WHERE position=1`,
      )
      .all()
      .map((r) => [String(r.session), r]),
  )
  for (const t of targets.values()) {
    if (privateTargets.has(t.id)) continue
    const last = latest.get(t.id)
    if (last?.source === '私聊派发') continue
    const queued = !!t.queuedCount
    if (!queued && ((!last && !waiting(t) && !t.thinking) || turns.has(String(last?.job)))) continue
    const usage = last ? turnUsage(store, t.id, String(last.job)) : undefined
    const phase: Phase = waiting(t)
      ? 'pending'
      : t.thinking
        ? 'running'
        : queued
          ? t.queuePaused
            ? 'paused'
            : 'queued'
          : outcome(String(usage?.state))
    rows.push({
      id: t.id,
      kind: 'dev',
      title: t.title,
      phase,
      target: t.id,
      agent: t.agent,
      at: t.updated,
      started: usage?.started,
      ended: usage?.ended,
      tokens: usage?.tokens,
      partial: usage?.partial,
      pulse:
        (phase === 'running' || phase === 'pending') && t.runningTurn && !turns.has(t.runningTurn)
          ? runtime.taskPulse(t.id, t.runningTurn)
          : undefined,
      recovery: phase === 'blocked' && last ? runtime.taskRecovery(t.id, String(last.job)) : undefined,
      issue: phase === 'blocked' ? usage?.issue : undefined,
      queue: t.queuedCount ? { count: t.queuedCount, paused: t.queuePaused } : undefined,
      step: queued
        ? '队列 ' + t.queuedCount + ' 条' + (t.queuePaused ? ' · 已暂停' : '')
        : phase === 'done'
          ? '最近一轮已结束'
          : undefined,
    })
  }
  return rows
    .map((r) => ({
      ...r,
      title: credential.test(r.title) ? '请在原会话核对任务' : r.title.slice(0, 240),
      step:
        r.phase === 'pending'
          ? r.step === '需要你回答问题'
            ? r.step
            : nextStep.pending
          : r.paused
            ? nextStep.paused
            : r.pulse?.warning
              ? '长时间没有新进展，请查看执行现场'
              : r.issue
                ? r.issue + ' · ' + nextStep[r.phase]
                : (r.step ?? nextStep[r.phase]),
    }))
    .sort((a, b) => b.at - a.at)
}
