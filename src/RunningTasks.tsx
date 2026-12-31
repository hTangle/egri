import { dateLocale, tr } from './i18n.ts'
import { useEffect, useState } from 'react'
import { Activity, SquareTerminal, Workflow, Layers, Info } from 'lucide-react'
import type { TaskTail, ActiveWork } from '../shared.ts'
import { Dialog, useUI } from './ui.tsx'
import { errorMessage, nativeRequest } from './remote.ts'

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
        ? Math.floor(minutes / 60) + tr(' 小时 ') + (minutes % 60) + tr(' 分')
        : minutes + ':' + String(seconds % 60).padStart(2, '0')}
    </small>
  )
}

const typeName = (job: ActiveWork) => (job.background ? tr('后台{0}', tr(job.kind)) : tr(job.kind))
const stateName = (job: ActiveWork) =>
  job.state === 'paused' ? tr('已暂停') : job.state === 'pending' ? tr('等待中') : tr('运行中')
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
    job.tools != null && job.tools + tr(' 次工具调用'),
    job.tokens != null && job.tokens.toLocaleString(dateLocale()) + ' tokens',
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
    <Dialog title={tr('后台任务详情')} onDismiss={close}>
      <div className="body job-detail">
        <strong>{job.title || typeName(job)}</strong>
        <div className="job-facts">
          <JobIcon job={job} />
          {typeName(job)} · {stateName(job)}
        </div>
        {parent && (
          <small>
            {tr('上级任务 ·')} {parent.title || typeName(parent)}
          </small>
        )}
        {progress(job) && <small>{progress(job)}</small>}
        {data.runtime && job.readable && (
          <>
            <button className="btn" disabled={busy} onClick={read}>
              <SquareTerminal size={15} />
              {busy ? tr('正在读取…') : tail ? tr('刷新输出') : tr('查看最新输出')}
            </button>
            {error && <small role="alert">{error}</small>}
            {tail && (
              <>
                <small>
                  {tr('已输出')} {tail.bytes.toLocaleString(dateLocale())} {tr('字节')}
                  {tail.truncated ? tr(' · 仅显示末尾片段') : ''}
                </small>
                <pre tabIndex={0}>{tail.output || tr('任务尚无输出')}</pre>
              </>
            )}
          </>
        )}
      </div>
    </Dialog>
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
        const label = background ? tr('后台任务') : tr('当前执行')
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
                    aria-haspopup={background ? 'dialog' : undefined}
                    title={background ? tr('查看任务详情') : undefined}
                    onClick={background ? () => select(job.id) : undefined}
                  >
                    <JobIcon job={job} />
                    <span>
                      <strong>{job.title || typeName(job)}</strong>
                      <small>
                        {tr(job.kind)} · {stateName(job)}
                      </small>
                      {parent && (
                        <small>
                          {tr('上级任务 ·')} {parent.title || typeName(parent)}
                        </small>
                      )}
                      {progress(job) && <small>{progress(job)}</small>}
                    </span>
                    <span className="job-meta">
                      <Elapsed ms={job.elapsedMs} />
                      {background && <Info size={14} aria-hidden="true" />}
                    </span>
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
