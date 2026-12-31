import type { Store } from './store.ts'
import type { Work } from './work.ts'

export const stageNames = { develop: '开发', verify: '验证' } as const
export const nextStep = {
  draft: '打开开发会话，核对草稿后发送',
  queued: '等待前一轮结束',
  running: '查看执行进度',
  pending: '处理审批或回答问题',
  blocked: '核对上轮结果再继续',
  verify: '请发起验证或记录人工核对结果',
  confirm: '核实验证结论，运行结束不代表验证通过',
  reply: '起草回复，核对后回填',
  done: '已回填',
  paused: '已暂停跟踪，执行不受影响',
  todo: '可转到开发会话',
  planned: '查看下次执行时间',
} as const
export type Phase = keyof typeof nextStep
export const phaseLabels: Record<Phase, string> = {
  draft: '待发送',
  queued: '已排队',
  running: '执行中',
  pending: '等我处理',
  blocked: '需跟进',
  verify: '待验证',
  confirm: '待确认验证',
  reply: '待回复',
  done: '已完成',
  paused: '已暂停',
  todo: '待安排',
  planned: '已安排',
}

const followUpReasons = {
  decision: '需要你决定下一步',
  repeat: '修复后验证仍未通过',
  evidence: '缺少有效的验证记录',
  access: '原咨询权限已变化',
} as const

// A turn's job ID and its recovery origin are stable, even if a later turn
// changes the title, model or result of the session.
export function workProgress(store: Store, w: Work) {
  const rounds = [
    ...(w.previous ?? []),
    ...(w.turn ? [{ turn: w.turn, stage: w.stage ?? ('develop' as const) }] : []),
  ]
  const rows = rounds.map(({ turn, stage }) => ({ turn, stage, ...turnUsage(store, w.target, turn) }))
  const last = w.turn ? rows.at(-1) : undefined
  const state = last?.state ?? w.state
  const task =
    w.task && w.source ? store.sessions.get(w.source)?.tasks?.find((t) => t.id === w.task) : undefined
  const question =
    state === 'running' &&
    w.turn &&
    store.db
      .prepare(
        "SELECT 1 FROM runtime_sessions WHERE id=? AND json_extract(json,'$.checkpoint.turn')=? AND json_extract(json,'$.checkpoint.questions')>0",
      )
      .get(w.target, w.turn)
  let phase: Phase
  if (w.closed) phase = 'done'
  else if (state === 'draft' || state === 'queued') phase = state
  else if (state === 'running')
    phase =
      question ||
      store.db
        .prepare('SELECT 1 FROM runtime_approval_audit WHERE session=? AND turn=? AND result IS NULL')
        .get(w.target, w.turn!)
        ? 'pending'
        : 'running'
  else if (state !== 'done' || w.blocker || w.verification === 'failed') phase = 'blocked'
  else if (w.verification === 'passed') phase = 'reply'
  else phase = w.stage === 'verify' ? 'confirm' : 'verify'
  const paused = !!(task?.paused ?? w.paused)
  const issue =
    !w.closed &&
    (last?.issue ?? (w.blocker && w.blockerReason ? followUpReasons[w.blockerReason] : undefined))
  return {
    issue: issue || undefined,
    phase,
    paused,
    rounds: rows,
    state,
    step: question
      ? '需要你回答问题'
      : issue ||
        (w.automatic && phase === 'running'
          ? w.stage === 'verify'
            ? '正在核对改动并执行验证'
            : w.previous?.length
              ? '验证未通过，正在继续修复'
              : '正在开发，完成后自动验证'
          : nextStep[phase]),
    at: last?.ended ?? last?.started ?? w.created,
  }
}

// Only link the exact originating owner question. Never infer a dispatch from timing.
export function dispatchUsage(store: Store, w: Work) {
  if (!w.automatic || !w.answer || !w.source || w.group) return
  const call = store.db
    .prepare(
      "SELECT job FROM calls WHERE session=? AND origin=? AND scope=? AND source='网页咨询' ORDER BY rowid DESC LIMIT 1",
    )
    .get(w.source, w.answer, w.bot)
  if (typeof call?.job === 'string') return turnUsage(store, w.source, call.job)
}

export function turnUsage(store: Store, target: string, turn: string) {
  const row = store.db
    .prepare(
      `SELECT state,started,ended,reason,input,output,input+output tokens,cached FROM calls WHERE session=? AND job=?`,
    )
    .get(target, turn)
  // A successful compression alone is not completion. Only a continuation
  // belonging to this exact turn may supersede its original failure.
  const recovery =
    row?.reason === 'compact'
      ? store.db
          .prepare(
            "SELECT state,ended,source,reason FROM calls WHERE session=? AND origin=? AND source IN ('压缩恢复','恢复续接') ORDER BY started DESC,rowid DESC LIMIT 1",
          )
          .get(target, turn)
      : undefined
  const final =
    recovery && (recovery.source === '恢复续接' || recovery.state === 'running') ? recovery : row
  const totals =
    row?.reason !== 'compact'
      ? {
          tokens: row?.tokens,
          input: row?.input,
          output: row?.output,
          cached: row?.cached,
          missing: row?.tokens == null,
        }
      : store.db
          .prepare(
            `SELECT sum(input+output) tokens, count(*)-count(input+output) missing,
 sum(input) input,sum(output) output,CASE WHEN count(cached)=count(*) THEN sum(cached) END cached FROM calls WHERE session=? AND (job=? OR origin=?)`,
          )
          .get(target, turn, turn)
  return {
    state: String(final?.state ?? 'interrupted'),
    issue:
      final?.reason === 'idle'
        ? '无进展超时'
        : final?.state === 'denied'
          ? '操作未获授权'
          : final?.state === 'failed'
            ? '执行失败'
            : !final || final.state === 'interrupted'
              ? '执行中断'
              : undefined,
    started: row ? Number(row.started) : undefined,
    ended: final?.ended ? Number(final.ended) : undefined,
    tokens: totals?.tokens == null ? undefined : Number(totals.tokens),
    input: totals?.missing || totals?.input == null ? undefined : Number(totals.input),
    output: totals?.missing || totals?.output == null ? undefined : Number(totals.output),
    partial: !!totals?.missing,
    cached: totals?.cached == null ? undefined : Number(totals.cached),
  }
}
