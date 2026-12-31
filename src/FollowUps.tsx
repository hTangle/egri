import { tr } from './i18n.ts'
import { useState } from 'react'
import {
  ArrowUpToLine,
  ChevronDown,
  ListOrdered,
  Pause,
  Pencil,
  Play,
  SendHorizontal,
  SquareChevronRight,
  X,
} from 'lucide-react'
import { manualCompact, manualPlan, nativeChannelPermission, platformNames, queueLimit } from '../shared.ts'
import type { FollowUp, FollowUpQueue, RemoteSession } from '../shared.ts'
import type { Controls } from './RemoteTools.tsx'
import './follow-ups.css'

export function FollowUps({
  queue: q,
  session,
  busy: running,
  invoke,
}: Controls & { queue: FollowUpQueue; session: RemoteSession }) {
  const [open, expand] = useState(true)
  const [view, preview] = useState('')
  const [edit, change] = useState<{ id: string; text: string; original: string }>()
  // A command can finish before the refreshed detail reaches this tab.
  const [submitted, waitFor] = useState('')
  const busy = running || submitted === q.revision
  const initializing = !session.nativeId || (session.thinking && !session.runningTurn)
  const [sending, setSending] = useState('')
  function canInsert(item: FollowUp) {
    if (manualPlan(session.agent, item.text) || manualCompact(session.agent, item.text)) return false
    if (!session.thinking || !session.steering || (item.imageIds?.length && session.agent !== 'codex'))
      return false
    const permission = item.source
      ? nativeChannelPermission(session.permission, item.source, session.feishuAccess?.full)
      : session.permission
    return session.runningPermission === permission
  }
  async function sendNow(item: FollowUp, insert = false) {
    if (busy || initializing) return
    const full = session.permission === 'full-access'
    const privileged = full && (!item.source || session.feishuAccess?.full)
    if (!insert && session.thinking) {
      const preview =
        (item.source ? tr(platformNames[item.source]) : tr('网页')) +
        (item.imageIds?.length ? ' · ' + item.imageIds.length + tr(' 张图片') : '') +
        ' · ' +
        item.text.slice(0, 160) +
        (item.text.length > 160 ? '…' : '')
      const prompt = [
        tr('中断当前任务并立即发送这条消息？'),
        preview,
        tr('待处理审批将失效，已执行的操作不会撤销。'),
        privileged && tr('这条消息将使用 Full Access 执行。'),
        q.items.length > 1 && tr('其他消息将按原顺序保留，等待你继续队列。'),
      ]
      if (!window.confirm(prompt.filter(Boolean).join('\n\n'))) return
    }
    setSending(item.id)
    try {
      await action(insert ? 'steer' : 'force', item.id)
    } finally {
      setSending('')
    }
  }
  async function action(action: string, item?: string, text?: string) {
    if (busy) return false
    waitFor(q.revision)
    const ok = await invoke('queue', {
      action,
      revision: q.revision,
      item,
      text,
      ...((action === 'force' || action === 'steer') && {
        ...(action === 'steer'
          ? { turn: session.runningTurn }
          : { interrupt: session.runningTurn ?? null }),
        fullAccess: session.permission === 'full-access' ? true : undefined,
      }),
    })
    if (!ok) waitFor('')
    return ok
  }
  const current = q.items.find((i) => i.id === edit?.id)
  const editing = !!current && !!q.paused
  return (
    <section
      className={'follow-ups' + (q.paused ? ' held' : '')}
      aria-label={tr('消息队列')}
      aria-busy={busy}
    >
      <div className="follow-head">
        <button aria-expanded={open} onClick={() => expand(!open)}>
          <ListOrdered size={16} />
          <strong>
            {q.paused ? tr('队列已暂停') : tr('待执行')} · {q.items.length}
          </strong>
          <ChevronDown size={14} />
        </button>
        <span>{q.paused ? '' : q.items.length >= queueLimit ? tr('已满') : tr('按顺序执行')}</span>
        <button
          className="link"
          disabled={busy || editing || !!(q.steering && q.paused)}
          onClick={() => action(q.paused ? 'resume' : 'pause')}
        >
          {q.paused ? (
            <>
              <Play size={14} />
              {tr('继续队列')}
            </>
          ) : (
            <>
              <Pause size={14} />
              {tr('暂停队列')}
            </>
          )}
        </button>
      </div>
      {open && (
        <>
          {q.paused && <p>{q.paused}</p>}
          {q.steering?.state === 'unknown' && (
            <p>{tr('请核对标为「待核对」的消息。移除后才能继续，系统不会自动重发。')}</p>
          )}
          {q.steering?.state === 'waiting' && <p>{tr('正在检查本轮权限和消息状态。')}</p>}
          <ol>
            {q.items.map((item, i) => {
              const insert = canInsert(item)
              const state = q.steering?.item === item.id ? q.steering.state : undefined
              const label =
                state === 'waiting'
                  ? tr('发送中…')
                  : state === 'sending'
                    ? tr('已发送，待接收')
                    : state === 'unknown'
                      ? tr('待核对')
                      : sending === item.id
                        ? tr('发送中…')
                        : insert
                          ? tr('插入本轮')
                          : session.thinking
                            ? tr('中断并发送')
                            : tr('立即发送')
              return (
                <li key={item.id}>
                  {editing && edit?.id === item.id ? (
                    <form
                      onSubmit={async (e) => {
                        e.preventDefault()
                        if (item.text === edit.original && (await action('edit', item.id, edit.text)))
                          change(undefined)
                      }}
                    >
                      <textarea
                        aria-label={tr('编辑排队消息')}
                        autoFocus
                        disabled={busy}
                        maxLength={32000}
                        rows={3}
                        value={edit.text}
                        onChange={(e) => change({ ...edit, text: e.target.value })}
                      />
                      {item.text !== edit.original && <small>{tr('该消息已更改，请取消后重新编辑')}</small>}
                      <div>
                        <button className="btn" type="button" onClick={() => change(undefined)}>
                          {tr('取消')}
                        </button>
                        <button
                          className="btn primary"
                          disabled={busy || !edit.text.trim() || item.text !== edit.original}
                        >
                          {tr('保存修改')}
                        </button>
                      </div>
                    </form>
                  ) : (
                    <>
                      <button
                        className="follow-text"
                        aria-expanded={view === item.id}
                        onClick={() => preview(view === item.id ? '' : item.id)}
                      >
                        <small>
                          {i + 1} · {item.source ? tr(platformNames[item.source]) : tr('网页')}
                        </small>
                        <span>
                          {item.imageIds?.length ? '[' + item.imageIds.length + tr(' 张图片] ') : ''}
                          {item.text}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="link follow-send"
                        title={
                          initializing
                            ? tr('等待原生会话就绪')
                            : state === 'sending'
                              ? tr('已发给 CLI，等待原生接收回执，无需重发')
                              : insert
                                ? tr('立即追加到当前会话，不中断任务或审批')
                                : session.thinking
                                  ? tr('中断当前任务并立即发送')
                                  : tr('只发送这一条')
                        }
                        disabled={busy || editing || initializing || !!q.steering}
                        onClick={() => sendNow(item, insert)}
                      >
                        {!state && <SendHorizontal size={14} />}
                        {label}
                      </button>
                      {insert && !state && (
                        <button
                          type="button"
                          className="icon"
                          title={tr('中断并发送')}
                          aria-label={tr('中断并发送')}
                          disabled={busy || editing || initializing || !!q.steering}
                          onClick={() => sendNow(item)}
                        >
                          <SquareChevronRight size={15} />
                        </button>
                      )}
                      {i > 0 && (
                        <button
                          className="icon"
                          title={tr('移到队首')}
                          disabled={busy || editing || !!state}
                          onClick={() => action('first', item.id)}
                        >
                          <ArrowUpToLine size={15} />
                        </button>
                      )}
                      {!item.source && (
                        <button
                          className="icon"
                          title={q.paused ? tr('编辑排队消息') : tr('暂停并编辑')}
                          disabled={busy || editing || !!state}
                          onClick={async () => {
                            if (q.paused || (await action('pause'))) {
                              change({ id: item.id, text: item.text, original: item.text })
                            }
                          }}
                        >
                          <Pencil size={14} />
                        </button>
                      )}
                      <button
                        className="icon"
                        title={tr('移除排队消息')}
                        disabled={busy || editing || state === 'sending'}
                        onClick={() => action('remove', item.id)}
                      >
                        <X size={16} />
                      </button>
                    </>
                  )}
                </li>
              )
            })}
          </ol>
        </>
      )}
    </section>
  )
}
