import { tr } from './i18n.ts'
import { useEffect, useState } from 'react'
import type { Compaction, RemoteMessage, RunProgress } from '../shared.ts'
import { ArrowUpRight, CircleAlert, Files } from 'lucide-react'

export const phases: Record<RunProgress['phase'], string> = {
  get starting() {
    return tr('正在启动 Claude Code')
  },
  get waiting() {
    return tr('等待模型响应')
  },
  get responding() {
    return tr('正在生成回复')
  },
  get thinking() {
    return tr('模型思考中')
  },
  get preparing() {
    return tr('正在准备工具参数')
  },
  get tool() {
    return tr('正在调用工具')
  },
  get retrying() {
    return tr('模型请求重试中')
  },
  get throttled() {
    return tr('模型限流，正在重试')
  },
  get compacting() {
    return tr('正在压缩上下文')
  },
  get background() {
    return tr('等待后台任务结束')
  },
  get finishing() {
    return tr('正在汇总用量')
  },
}

function duration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return seconds < 60
    ? seconds + tr(' 秒')
    : Math.floor(seconds / 60) + tr(' 分 ') + (seconds % 60) + tr(' 秒')
}

function useElapsed(elapsedMs: number, running: boolean) {
  const [elapsed, setElapsed] = useState(elapsedMs)
  useEffect(() => {
    if (!running) return
    // The browser and the remote server may have different wall clocks.
    const baseline = performance.now() - elapsedMs
    setElapsed(elapsedMs)
    const timer = window.setInterval(() => setElapsed(performance.now() - baseline), 1000)
    return () => window.clearInterval(timer)
  }, [elapsedMs, running])
  return running ? elapsed : elapsedMs
}

const compactLabels = {
  get running() {
    return tr('正在压缩上下文')
  },
  get completed() {
    return tr('上下文已压缩')
  },
  get failed() {
    return tr('上下文压缩失败')
  },
  get interrupted() {
    return tr('上下文压缩已中断')
  },
  get unknown() {
    return tr('压缩结果未确认')
  },
}
export function CompactStatus({
  info,
  busy,
  handoff,
  configure,
}: {
  info: Compaction
  busy: boolean
  handoff: () => void
  configure?: () => void
}) {
  const elapsed = useElapsed(info.elapsedMs, info.state === 'running')
  const warning = info.state !== 'completed' && info.state !== 'running'
  return (
    <div className="compact-status" data-warning={warning}>
      {warning ? <CircleAlert size={16} /> : <Files size={16} />}
      <div>
        <div className="compact-meta">
          <strong role="status">{compactLabels[info.state]}</strong>
          {info.recovery && (
            <span>{info.recovery.resumed ? tr('主模型已续接') : tr('自动恢复 · 仅一次')}</span>
          )}
          {info.model && (
            <span>
              {tr('模型 ·')} {info.model}
            </span>
          )}
          {info.historical && <span>{tr('上轮最近一次 · 网关记录')}</span>}
          <span>
            {tr('耗时')}{' '}
            {elapsed < 1000 && info.state !== 'running' ? elapsed + tr(' 毫秒') : duration(elapsed)}
          </span>
          <span>
            {tr('重试')} {info.retries} {tr('次')}
          </span>
        </div>
        {info.recovery && (
          <div className="compact-reason">
            {tr('首次压缩耗时')} {duration(info.recovery.elapsedMs)}
            {tr('，重试')} {info.recovery.retries} {tr('次。')}
            {info.recovery.reason}
          </div>
        )}
        {info.reason && <div className="compact-reason">{info.reason}</div>}
      </div>
      {warning && configure && (
        <button className="link" disabled={busy} onClick={configure}>
          {tr('选择压缩模型')}
        </button>
      )}
      <button className="link" disabled={busy} onClick={handoff}>
        {tr('带摘要新建会话')} <ArrowUpRight size={14} />
      </button>
    </div>
  )
}
export function DeadlineStatus({ idleMs }: { idleMs: number }) {
  const left = Math.max(0, -useElapsed(-idleMs, true))
  return (
    <small className="deadline-status" data-soon={left <= 300000}>
      {left === 0 ? tr('正在核对执行状态') : tr('若无新进展，{0} 后停止', duration(left))}
    </small>
  )
}

export function NativeWork({ progress }: { progress: RunProgress }) {
  if ((!progress.executing && !progress.background) || progress.unconfirmed) return null
  return (
    <span>
      {tr('无进展计时已暂停')}
      {progress.bashTimeoutMs
        ? tr(' · Bash 指定超时 ') +
          (progress.bashTimeoutMs < 1000
            ? progress.bashTimeoutMs + tr(' 毫秒')
            : duration(progress.bashTimeoutMs))
        : ''}
    </span>
  )
}

export function LiveProgress({ progress }: { progress: RunProgress }) {
  const { phase, elapsedMs, steps } = progress
  const elapsed = useElapsed(elapsedMs, true)
  return (
    <span className="run-progress">
      {phase !== 'compacting' && (
        <span role="status">
          {progress.executing
            ? phases.tool
            : phase === 'starting' && progress.background
              ? phases.background
              : phases[phase]}
        </span>
      )}
      {!!progress.background && (
        <span>
          {tr('后台运行中')} {progress.background} {tr('项')}
        </span>
      )}
      <NativeWork progress={progress} />
      <span>
        {tr('本轮')} {duration(elapsed)}
      </span>
      <span>{steps ? steps + tr(' 个工具步骤') : tr('暂无工具调用记录')}</span>
    </span>
  )
}

// Summarize only a complete, adjacent user → answer/error pair. No inference
// across a page boundary, an inserted instruction or an unfinished stream.
export function singleReply(rows: (RemoteMessage | RemoteMessage[])[], index: number, running: boolean) {
  const previous = rows[index - 1]
  const row = rows[index]
  const next = rows[index + 1]
  if (
    !previous ||
    Array.isArray(previous) ||
    previous.role !== 'user' ||
    previous.steeredInto ||
    Array.isArray(row) ||
    row.live ||
    row.scheduleReceipt ||
    row.time < previous.time ||
    (next ? Array.isArray(next) || next.role !== 'user' || next.steeredInto : running)
  )
    return
  const elapsed = duration(row.time - previous.time)
  if (row.role === 'error') return tr('本轮 {0}，没有保存的正文或工具调用记录。', elapsed)
  if (row.role === 'agent') return tr('首条回复用时 {0} · 无工具调用记录', elapsed)
}

export function ActivitySummary({
  work,
}: {
  work: NonNullable<import('../shared.ts').RemoteSession['workNow']>
}) {
  const elapsed = useElapsed(work.elapsedMs, true)
  const since = Math.max(0, elapsed - work.elapsedMs + (work.sinceProgressMs ?? 0))
  const why = work.waitingFor
  if (!why) return null
  const state =
    why === 'approval'
      ? tr('等待审批')
      : why === 'answer'
        ? tr('等待你的回答')
        : why === 'verify'
          ? tr('未确认命令进程，正在等待进展')
          : why === 'starting'
            ? tr('正在启动执行器')
            : phases[why]
  return (
    <section className="turn-activity" aria-label={tr('任务进度')}>
      <strong>{state}</strong>
      <div>
        {tr('本轮已运行')}
        <time>{duration(elapsed)}</time>
      </div>
      <div>
        {tr('上次有效进展')}
        <time>{tr('{0}前', duration(since))}</time>
      </div>
    </section>
  )
}
