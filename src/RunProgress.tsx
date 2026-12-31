import { useEffect, useState } from 'react'
import type { Compaction, RemoteMessage, RunProgress } from '../shared.ts'
import { ArrowUpRight, CircleAlert, Files } from 'lucide-react'

export const phases: Record<RunProgress['phase'], string> = {
  starting: '正在启动 Claude Code',
  waiting: '等待模型响应',
  responding: '正在生成回复',
  thinking: '模型思考中',
  preparing: '正在准备工具参数',
  tool: '正在调用工具',
  retrying: '模型请求重试中',
  throttled: '模型限流，正在重试',
  compacting: '正在压缩上下文',
  background: '等待后台任务结束',
  finishing: '正在汇总用量',
}

function duration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return seconds < 60 ? seconds + ' 秒' : Math.floor(seconds / 60) + ' 分 ' + (seconds % 60) + ' 秒'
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
  running: '正在压缩上下文',
  completed: '上下文已压缩',
  failed: '上下文压缩失败',
  interrupted: '上下文压缩已中断',
  unknown: '压缩结果未确认',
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
          {info.recovery && <span>{info.recovery.resumed ? '主模型已续接' : '自动恢复 · 仅一次'}</span>}
          {info.model && <span>模型 · {info.model}</span>}
          {info.historical && <span>上轮最近一次 · 网关记录</span>}
          <span>
            耗时 {elapsed < 1000 && info.state !== 'running' ? elapsed + ' 毫秒' : duration(elapsed)}
          </span>
          <span>重试 {info.retries} 次</span>
        </div>
        {info.recovery && (
          <div className="compact-reason">
            首次压缩耗时 {duration(info.recovery.elapsedMs)}，重试 {info.recovery.retries} 次。
            {info.recovery.reason}
          </div>
        )}
        {info.reason && <div className="compact-reason">{info.reason}</div>}
      </div>
      {warning && configure && (
        <button className="link" disabled={busy} onClick={configure}>
          选择压缩模型
        </button>
      )}
      <button className="link" disabled={busy} onClick={handoff}>
        带摘要新建会话 <ArrowUpRight size={14} />
      </button>
    </div>
  )
}
export function DeadlineStatus({ idleMs }: { idleMs: number }) {
  const left = Math.max(0, -useElapsed(-idleMs, true))
  return (
    <small className="deadline-status" data-soon={left <= 300000}>
      {left === 0 ? '正在核对执行状态' : '若无新进展，' + duration(left) + ' 后停止'}
    </small>
  )
}

export function NativeWork({ progress }: { progress: RunProgress }) {
  if (!progress.executing && !progress.background) return null
  return (
    <span>
      无进展计时已暂停
      {progress.bashTimeoutMs
        ? ' · Bash 指定超时 ' +
          (progress.bashTimeoutMs < 1000
            ? progress.bashTimeoutMs + ' 毫秒'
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
      {phase !== 'compacting' && <span role="status">{phases[phase]}</span>}
      {!!progress.background && <span>后台运行中 {progress.background} 项</span>}
      <NativeWork progress={progress} />
      <span>本轮 {duration(elapsed)}</span>
      <span>{steps ? steps + ' 个工具步骤' : '暂无工具调用记录'}</span>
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
  if (row.role === 'error') return `本轮 ${elapsed}，没有保存的正文或工具调用记录。`
  if (row.role === 'agent') return `首条回复用时 ${elapsed} · 无工具调用记录`
}
