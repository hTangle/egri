import { dateLocale, tr } from './i18n.ts'
import { useEffect, useState } from 'react'
import { BookOpen, ChevronDown, ChevronRight, History, RotateCw, ShieldCheck } from 'lucide-react'
import { platformNames, type GroupMemory, type GroupRequest, type PlatformRecord } from '../shared.ts'
import { Badge, Brand, useUI } from './ui.tsx'
import './platform-records.css'

function useRecords<T>(url: string, revision: string) {
  const [result, setResult] = useState<T>()
  const [error, fail] = useState(false)
  const [reload, retry] = useState(0)
  useEffect(() => {
    if (!url) return
    const request = new AbortController()
    fail(false)
    fetch('/api/' + url, { signal: request.signal })
      .then((r) => {
        if (!r.ok) throw Error()
        return r.json()
      })
      .then((value) => {
        if (!request.signal.aborted) setResult(value)
      })
      .catch(() => {
        if (!request.signal.aborted) {
          fail(true)
          setResult(undefined)
        }
      })
    return () => request.abort()
  }, [url, revision, reload])
  return { result, error, retry: () => retry((x) => x + 1) }
}
function stamp(time: number) {
  return new Date(time).toLocaleString(dateLocale(), {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}
const status = {
  get idle() {
    return tr('已处理')
  },
  get failed() {
    return tr('未完成')
  },
  get waiting() {
    return tr('等待中')
  },
  get running() {
    return tr('处理中')
  },
}
function RecordsPage({ page, turn }: { page: number; turn: (n: number) => void }) {
  const { select, data } = useUI()
  const { result, error, retry } = useRecords<{ records: PlatformRecord[]; more: boolean }>(
    'platform-history?page=' + page,
    data.revision,
  )
  if (error)
    return (
      <button className="link" onClick={retry}>
        {tr('读取失败，重试')}
      </button>
    )
  if (!result) return <p className="muted">{tr('正在读取…')}</p>
  return (
    <>
      {result.records.map((r) => (
        <button className="record-item" key={r.id} onClick={() => select(r.id)}>
          <Brand p={r.inbox!} />
          <span className="grow">
            <b>{r.title}</b>
            <small>
              {tr(platformNames[r.inbox!])} · {r.group ? tr('群聊') : tr('私聊')} ·{' '}
              {data.bots.find((b) => b.id === r.bot)?.name} · {stamp(r.updated)}
            </small>
          </span>
          <Badge state={r.status === 'failed' ? 'warn' : 'gray'}>
            {r.archived ? tr('已归档') : status[r.status]}
          </Badge>
          <ChevronRight size={15} />
        </button>
      ))}
      {!result.records.length && <p className="muted">{tr('暂无平台消息记录')}</p>}
      {(result.more || page > 0) && (
        <div className="between">
          <button className="btn" disabled={!page} onClick={() => turn(page - 1)}>
            {tr('上一页')}
          </button>
          {tr('第')} {page + 1} {tr('页')}
          <button className="btn" disabled={!result.more} onClick={() => turn(page + 1)}>
            {tr('下一页')}
          </button>
        </div>
      )}
    </>
  )
}
export function PlatformRecords() {
  const [open, show] = useState(false)
  const [page, turn] = useState(0)
  return (
    <section className="platform-records">
      <button className="records-head" aria-expanded={open} onClick={() => show(!open)}>
        <History size={17} /> {tr('消息记录')} {open ? <ChevronDown /> : <ChevronRight />}
      </button>
      {open && (
        <div className="records-list">
          <span>{tr('只展示你有权查看的飞书记录')}</span>
          <RecordsPage key={page} page={page} turn={turn} />
        </div>
      )}
    </section>
  )
}
function EditGroupNote({ item, bot }: { item: GroupMemory; bot: string }) {
  const { act } = useUI()
  const [editing, toggle] = useState(false)
  const [summary, change] = useState(item.summary)
  const [decisions, decide] = useState(item.decisions.join('\n'))
  const [tasks, plan] = useState(item.tasks.join('\n'))
  const lines = (s: string) =>
    s
      .split('\n')
      .map((t) => t.trim())
      .filter(Boolean)
  if (!editing)
    return (
      <button className="link" onClick={() => toggle(true)}>
        {tr('编辑摘要')}
      </button>
    )
  return (
    <form
      className="stack"
      onSubmit={async (e) => {
        e.preventDefault()
        if (
          await act('group-memory-edit', {
            bot,
            id: item.id,
            updated: item.updated,
            summary,
            decisions: lines(decisions),
            tasks: lines(tasks),
          })
        )
          toggle(false)
      }}
    >
      <small>
        {tr('此处内容可能出现在原群答复中。不要填写个人信息。决定和待办各限 5 行，每行 150 字。')}
      </small>
      <label>
        {tr('摘要')}
        <textarea
          rows={3}
          maxLength={400}
          required
          value={summary}
          onChange={(e) => change(e.target.value)}
        />
      </label>
      <label>
        {tr('已决定')}
        <textarea value={decisions} onChange={(e) => decide(e.target.value)} />
      </label>
      <label>
        {tr('待办')}
        <textarea value={tasks} onChange={(e) => plan(e.target.value)} />
      </label>
      <div className="between">
        <button className="btn" type="button" onClick={() => toggle(false)}>
          {tr('取消')}
        </button>
        <button className="btn primary">{tr('保存摘要')}</button>
      </div>
    </form>
  )
}
export function GroupMemories() {
  const { data, act } = useUI()
  const [expanded, toggle] = useState(false)
  const [pending, confirm] = useState('')
  const [page, setPage] = useState(0)
  const {
    result: loaded,
    error,
    retry,
  } = useRecords<{ bot: string; items: GroupMemory[]; page: number; more: boolean }>(
    expanded ? 'group-memories?page=' + page : '',
    data.revision,
  )
  const result = loaded?.page === page ? loaded : undefined
  return (
    <section className="platform-records">
      <button
        className="records-head"
        aria-expanded={expanded}
        onClick={() => {
          toggle(!expanded)
          setPage(0)
          confirm('')
        }}
      >
        <BookOpen size={17} />
        {tr('群聊记忆')} {expanded ? <ChevronDown /> : <ChevronRight />}
      </button>
      {expanded && (
        <div className="records-list">
          <p>{tr('仅你可在工作台管理全部群摘要。删除后不会再用于回答，飞书原消息仍保留。')}</p>
          {(page > 0 || result?.more) && (
            <div className="between">
              <button
                className="btn"
                disabled={!page}
                onClick={() => {
                  confirm('')
                  setPage(page - 1)
                }}
              >
                {tr('上一页')}
              </button>
              <span>{page + 1}</span>
              <button
                className="btn"
                disabled={!result?.more}
                onClick={() => {
                  confirm('')
                  setPage(page + 1)
                }}
              >
                {tr('下一页')}
              </button>
            </div>
          )}
          {error ? (
            <button className="link" onClick={retry}>
              {tr('读取失败，重试')}
            </button>
          ) : !result ? (
            <p>{tr('正在读取…')}</p>
          ) : !result.items.length ? (
            <p>{tr('暂无群聊记忆')}</p>
          ) : null}
          {result?.items.map((r) => (
            <div className="group-review" key={r.id}>
              <small>
                {r.chat} · {r.threaded ? tr('话题内') : tr('群内')} · {stamp(r.updated)}
              </small>
              <p>
                <strong>{r.title}</strong>
              </p>
              <p>{r.summary}</p>
              {r.decisions.map((v, i) => (
                <p key={'d' + i}>
                  {tr('已决定 ·')} {v}
                </p>
              ))}
              {r.tasks.map((v, i) => (
                <p key={'t' + i}>
                  {tr('待办 ·')} {v}
                </p>
              ))}
              {pending === r.id ? (
                <div className="between">
                  <button className="btn" onClick={() => confirm('')}>
                    {tr('取消')}
                  </button>
                  <button
                    className="btn"
                    onClick={async () => {
                      if (await act('group-forget', { bot: result.bot, id: r.id })) confirm('')
                    }}
                  >
                    {tr('确认删除')}
                  </button>
                </div>
              ) : (
                <div className="stack">
                  <EditGroupNote key={r.updated} item={r} bot={result.bot} />
                  <button className="link" onClick={() => confirm(r.id)}>
                    {tr('删除记忆')}
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
export function GroupReviews() {
  const { data, open, act } = useUI()
  const [expanded, toggle] = useState(false)
  const { result, error, retry } = useRecords<{ items: GroupRequest[] }>(
    expanded ? 'group-requests' : '',
    data.revision,
  )
  return (
    <section className="platform-records">
      <button className="records-head" aria-expanded={expanded} onClick={() => toggle(!expanded)}>
        <ShieldCheck size={17} />
        {tr('群写入申请 ·')} {data.groupPending} {tr('条待审核')}
        {expanded ? <ChevronDown /> : <ChevronRight />}
      </button>
      {expanded && (
        <div className="records-list">
          <p>{tr('只有你可以处理。批准后进入开发草稿，发送前不会执行。申请保留 7 天。')}</p>
          {error && (
            <button className="btn" onClick={retry}>
              <RotateCw />
              {tr('重试')}
            </button>
          )}
          {result?.items.map((r) => (
            <div className="group-review" key={r.id}>
              <small>
                {tr('飞书群')} {r.chat} · {stamp(r.created)} · {r.id}
              </small>
              <div>
                {tr('申请人')} {r.sender}
              </div>
              <p>
                {r.question.slice(0, 240)}
                {r.question.length > 240 ? '…' : ''}
              </p>
              <div className="between">
                <button
                  className="btn"
                  onClick={() => act('group-decision', { id: r.id, action: 'reject' })}
                >
                  {tr('拒绝')}
                </button>
                <button className="btn primary" onClick={() => open({ type: 'groupReview', request: r })}>
                  {tr('审核申请')}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
