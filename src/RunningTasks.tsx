import { useEffect, useState } from 'react'
import { Activity, ChevronDown, ChevronRight, SquareTerminal, Workflow, Layers } from 'lucide-react'
import type { ActiveWork } from '../shared.ts'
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
function JobIcon({ job }: { job?: ActiveWork }) {
  const Icon =
    job?.kind === '子任务'
      ? Workflow
      : job?.kind === '命令'
        ? SquareTerminal
        : job?.background
          ? Layers
          : Activity
  return <Icon size={15} aria-hidden="true" />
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
  const items = rows.flatMap((row) => {
    if (!row.workNow || row.archived || (row.state !== 'running' && row.state !== 'pending')) return []
    const jobs: (ActiveWork | undefined)[] = row.workNow.jobs.length ? row.workNow.jobs : [undefined]
    return jobs.map((job) => ({ row, job, elapsed: job?.elapsedMs ?? row.workNow!.elapsedMs }))
  })
  if (!items.length) return null
  items.sort((a, b) => Number(!!b.job?.background) - Number(!!a.job?.background) || b.elapsed - a.elapsed)
  const background = items.filter((x) => x.job?.background).length
  return (
    <section className="side-running" aria-label="进行中的任务">
      <button className="running-heading" onClick={() => fold(!folded)} aria-expanded={!folded}>
        {folded ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
        进行中 <span>{items.length}</span>
        {background > 0 && <small>后台 {background}</small>}
      </button>
      {!folded && (
        <div className="running-list">
          {items.map(({ row, job, elapsed }) => {
            const status =
              row.state === 'pending'
                ? row.awaitingAnswer
                  ? '待回答'
                  : '待审批'
                : job
                  ? typeName(job)
                  : '执行中'
            const title = job?.title || row.title
            const context = (job?.title ? row.title : row.project) + ' · ' + status
            return (
              <button
                key={row.key + '/' + (job?.id ?? 'turn')}
                className="running-item"
                title={title + ' · ' + context}
                aria-current={row.key === active ? 'true' : undefined}
                onClick={() => pick(row)}
              >
                <JobIcon job={job} />
                <span>
                  <strong>{title}</strong>
                  <small>{context}</small>
                </span>
                <Elapsed ms={elapsed} />
              </button>
            )
          })}
        </div>
      )}
    </section>
  )
}

export function SessionJobs({ jobs }: { jobs: ActiveWork[] }) {
  return (
    <section aria-label="本轮执行任务" className="session-jobs">
      <div className="section-title">
        <h4>本轮任务</h4>
        <span className="count">{jobs.length}</span>
      </div>
      <div className="running-list">
        {jobs.map((job, i) => (
          <div key={job.id} className="running-item">
            <JobIcon job={job} />
            <span>
              <strong>{job.title || typeName(job) + ' ' + (i + 1)}</strong>
              <small>{job.title ? typeName(job) + ' · ' : ''}运行中</small>
            </span>
            <Elapsed ms={job.elapsedMs} />
          </div>
        ))}
      </div>
    </section>
  )
}
