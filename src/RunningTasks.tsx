import { useEffect, useState } from 'react'
import { Activity, ChevronDown, ChevronRight, SquareTerminal, Workflow, Layers, Info } from 'lucide-react'
import { remoteAgents, type TaskTail, type ActiveWork } from '../shared.ts'
import { Dialog, useUI } from './ui.tsx'
import { errorMessage, nativeRequest } from './remote.ts'
import type { Entry } from './sessions.ts'

function Elapsed({ ms }: { ms: number }) {
  const [seconds, tick] = useState(Math.floor(ms / 1000))
  useEffect(() => {
    const start = performance.now() - ms
    const update = () => tick(Math.max(0, Math.floor((performance.now() - start) / 1000)))
    update()
    const timer = window.setInterval(update, 1000)
    return () => window.clearInterval(timer)
  }, [ms])
  const minutes = Math.floor(seconds / 60)
  return (
    <small className="job-age">
      {minutes >= 60
        ? Math.floor(minutes / 60) + ' 小时 ' + (minutes % 60) + ' 分'
        : minutes + ':' + String(seconds % 60).padStart(2, '0')}
    </small>
  )
}

const typeName = (job: ActiveWork) => (job.background ? '后台' : '') + job.kind
const stateName = (job: ActiveWork) =>
  job.state === 'paused' ? '已暂停' : job.state === 'pending' ? '等待中' : '运行中'
function JobIcon({ job }: { job: ActiveWork }) {
  const Icon =
    job.kind === '命令'
      ? SquareTerminal
      : job.kind === '子任务' || job.kind === '工作流'
        ? Workflow
        : job.kind === '监控'
          ? Activity
          : Layers
  return <Icon size={15} aria-hidden="true" />
}
function progress(job: ActiveWork) {
  return [
    job.tools != null && job.tools + ' 次工具调用',
    job.tokens != null && job.tokens.toLocaleString() + ' tokens',
  ]
    .filter(Boolean)
    .join(' · ')
}
function TaskDetails({
  job,
  session,
  parent,
  close,
}: {
  job: ActiveWork
  session: string
  parent?: ActiveWork
  close: () => void
}) {
  const [tail, setTail] = useState<TaskTail>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const { data } = useUI()
  async function read() {
    setBusy(true)
    setError('')
    try {
      setTail(await nativeRequest<TaskTail>('taskTail', { id: session, task: job.id }))
    } catch (e) {
      setTail(undefined)
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog title="后台任务详情" onDismiss={close}>
      <div className="body job-detail">
        <strong>{job.title || typeName(job)}</strong>
        <div className="job-facts">
          <JobIcon job={job} />
          {typeName(job)} · {stateName(job)}
        </div>
        {parent && <small>上级任务 · {parent.title || typeName(parent)}</small>}
        {progress(job) && <small>{progress(job)}</small>}
        {data.runtime && job.readable && (
          <>
            <button className="btn" disabled={busy} onClick={read}>
              <SquareTerminal size={15} />
              {busy ? '正在读取…' : tail ? '刷新输出' : '查看最新输出'}
            </button>
            {error && <small role="alert">{error}</small>}
            {tail && (
              <>
                <small>
                  已输出 {tail.bytes.toLocaleString()} 字节{tail.truncated ? ' · 仅显示末尾片段' : ''}
                </small>
                <pre tabIndex={0}>{tail.output || '任务尚无输出'}</pre>
              </>
            )}
          </>
        )}
      </div>
    </Dialog>
  )
}

export function RunningTasks({
  rows,
  active,
  pick,
}: {
  rows: Entry[]
  active: string
  pick: (row: Entry) => void
}) {
  const [folded, fold] = useState(false)
  const [selected, select] = useState<string>()
  // The native task inventory already represents the agent's live set. A
  // thinking turn, an approval, and ordinary foreground steps are not jobs.
  const items = rows.flatMap((row) =>
    row.archived
      ? []
      : (row.workNow?.jobs ?? []).filter((job) => job.background).map((job) => ({ row, job })),
  )
  if (!items.length) return null
  items.sort((a, b) => b.job.elapsedMs - a.job.elapsedMs)
  const current = items.find((item) => item.job.id === selected)
  return (
    <section className="side-running" aria-label="后台任务">
      <button className="running-heading" onClick={() => fold(!folded)} aria-expanded={!folded}>
        {folded ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
        后台任务 <span>{items.length}</span>
      </button>
      {!folded && (
        <div className="running-list">
          {items.map(({ row, job }) => {
            const title = job.title || typeName(job)
            const agent = row.agent && (row.pluginName || remoteAgents[row.agent])
            const context = [agent, row.title].filter(Boolean).join(' · ')
            return (
              <div key={row.key + '/' + job.id} className="job-line">
                <button
                  className="running-item"
                  title={title + ' · ' + context}
                  aria-current={row.key === active ? 'true' : undefined}
                  onClick={() => pick(row)}
                >
                  <JobIcon job={job} />
                  <span>
                    <strong>{title}</strong>
                    <small>{context}</small>
                    <span className="job-status">
                      <small>
                        {job.kind} · {stateName(job)}
                      </small>
                      <Elapsed ms={job.elapsedMs} />
                    </span>
                  </span>
                </button>
                <button
                  className="icon"
                  aria-label={'查看任务详情 · ' + title}
                  title="查看任务详情"
                  onClick={() => select(job.id)}
                >
                  <Info size={15} />
                </button>
              </div>
            )
          })}
        </div>
      )}
      {current && (
        <TaskDetails
          key={current.job.id}
          job={current.job}
          session={current.row.id}
          parent={current.row.workNow?.jobs.find((j) => j.id === current.job.parent)}
          close={() => select(undefined)}
        />
      )}
    </section>
  )
}

export function SessionJobs({ session, jobs }: { session: string; jobs: ActiveWork[] }) {
  const [selected, select] = useState<string>()
  const current = jobs.find((j) => j.id === selected && j.background)
  return (
    <>
      {[true, false].map((background) => {
        const group = jobs.filter((j) => j.background === background)
        if (!group.length) return null
        const label = background ? '后台任务' : '当前执行'
        return (
          <section key={label} aria-label={label} className="session-jobs">
            <div className="section-title">
              <h4>{label}</h4>
              <span className="count">{group.length}</span>
            </div>
            <div className="running-list">
              {group.map((job) => {
                const Tag = background ? 'button' : 'div'
                const parent = jobs.find((j) => j.id === job.parent)
                return (
                  <Tag
                    key={job.id}
                    className="running-item"
                    onClick={background ? () => select(job.id) : undefined}
                  >
                    <JobIcon job={job} />
                    <span>
                      <strong>{job.title || typeName(job)}</strong>
                      <small>
                        {job.kind} · {stateName(job)}
                      </small>
                      {parent && <small>上级任务 · {parent.title || typeName(parent)}</small>}
                      {progress(job) && <small>{progress(job)}</small>}
                    </span>
                    <Elapsed ms={job.elapsedMs} />
                  </Tag>
                )
              })}
            </div>
          </section>
        )
      })}
      {current && (
        <TaskDetails
          key={current.id}
          job={current}
          session={session}
          parent={jobs.find((j) => j.id === current.parent)}
          close={() => select(undefined)}
        />
      )}
    </>
  )
}
