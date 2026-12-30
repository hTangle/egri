import { timeoutDefaults } from '../timeouts.ts'
import { PageState } from './PageState.tsx'
import { useEffect, useState } from 'react'
import { CalendarClock, ArrowUpRight, Pause, Play, Pencil, Trash2, RefreshCw } from 'lucide-react'
import {
  cadences,
  nativePermissions,
  remoteAgents,
  scheduleBinding,
  scheduleStates,
  timingLabel,
} from '../shared.ts'
import type { Schedule, Timing, RemoteSession } from '../shared.ts'
import { errorMessage } from './remote.ts'
import { projectName } from './sessions.ts'
import { Dialog, useUI } from './ui.tsx'
import './schedules.css'

type Undo = { session: string; revision: string; label: string }
function display(at: number, tz: string) {
  return new Date(at).toLocaleString('zh-CN', {
    timeZone: tz,
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}
function title(s: RemoteSession) {
  const agent = remoteAgents[s.agent]
  return [projectName(s.directory), s.title, ...(s.title.endsWith(' · ' + agent) ? [] : [agent])].join(
    ' · ',
  )
}
type EditorProps = {
  task: Schedule
  busy: boolean
  save: (input: object) => void
  back: () => void
}
function Editor({ task, busy, save, back }: EditorProps) {
  const { remote, data } = useUI()
  const s = remote.index?.sessions.find(
    (item) => item.id === task.session && item.active && !item.plugin && !item.archived,
  )
  const direct = task.session.startsWith('private:')
  const [text, write] = useState(task.text)
  const [cadence, repeat] = useState<Timing['cadence']>(task.timing.cadence)
  const [time, setTime] = useState(task.timing.time ?? '10:00')
  const custom = task.timing.cadence === 'cron' ? task.timing : undefined
  const [expression, setExpression] = useState(custom?.expression ?? '0 10 * * 1,3,5')
  const [from, setFrom] = useState(custom?.from ?? '')
  const [until, setUntil] = useState(custom?.until ?? '')
  const [tz, setZone] = useState(task.timing.zone)
  const [skip, setSkip] = useState(custom?.skipDates?.join(', ') ?? '')
  const [extra, setExtra] = useState(custom?.extraTimes?.join(', ') ?? '')
  const [preview, showPreview] = useState<{ key: string; value: string }>()
  const list = (value: string) => value.split(/[\s,，、]+/).filter(Boolean)
  const [date, setDate] = useState(
    task.timing.date ?? new Date().toLocaleDateString('sv-SE', { timeZone: tz }),
  )
  const [day, setDay] = useState(task.timing.weekday ?? 1)
  const timing: Timing =
    cadence === 'cron'
      ? {
          cadence,
          zone: tz,
          expression,
          skipDates: list(skip),
          extraTimes: list(extra),
          from: from || undefined,
          until: until || undefined,
        }
      : {
          cadence,
          time: cadence === 'hourly' ? '00:' + time.slice(3) : time,
          zone: tz,
          date: cadence === 'once' ? date : undefined,
          weekday: cadence === 'weekly' ? day : undefined,
        }
  const key = JSON.stringify(timing)
  async function showTimes() {
    try {
      const result = await remote.api.request<{ times: number[] }>('schedule', {
        action: 'preview',
        timing,
      })
      showPreview({ key, value: result.times.map((t) => display(t, tz)).join(' · ') })
    } catch (e) {
      showPreview({ key, value: errorMessage(e) })
    }
  }
  const blocked = !direct && !s
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault()
        if (!text.trim() || blocked) return
        save({
          action: 'edit',
          id: task.id,
          revision: task.revision,
          timing,
          text,
          binding: s ? scheduleBinding(s) : task.binding,
        })
      }}
    >
      {direct ? (
        <strong>本人飞书 · 机器人普通私聊</strong>
      ) : (
        <strong>{s ? title(s) : '执行会话不可用，请先恢复会话'}</strong>
      )}
      {s && (
        <div className="schedule-context">
          {s.directory}
          <br />
          {s.model || '默认模型'} · {nativePermissions[s.agent]?.[s.permission] ?? s.permission}
          {s.links.length > 0 ? ' · 同步至本人飞书话题' : ''}
          {s.permission === 'full-access' && <div>定时执行使用默认审批，不继承 Full Access。</div>}
        </div>
      )}
      <label>
        任务内容
        <textarea
          required
          rows={4}
          maxLength={32000}
          value={text}
          onChange={(e) => write(e.target.value)}
          placeholder="例如，检查最近一天的提交，总结改动和待处理的问题"
        />
      </label>
      <div className="schedule-grid">
        <label>
          重复方式
          <select value={cadence} onChange={(e) => repeat(e.target.value as Timing['cadence'])}>
            {Object.entries(cadences).map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
        {cadence === 'once' && (
          <label>
            日期
            <input type="date" required value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
        )}
        {cadence === 'weekly' && (
          <label>
            星期
            <select value={day} onChange={(e) => setDay(Number(e.target.value))}>
              {[1, 2, 3, 4, 5, 6, 0].map((n) => (
                <option key={n} value={n}>
                  周{'日一二三四五六'[n]}
                </option>
              ))}
            </select>
          </label>
        )}
        {cadence === 'cron' ? (
          <>
            <label style={{ gridColumn: '1/-1' }}>
              Cron 表达式（分 时 日 月 周）
              <input
                required
                value={expression}
                onChange={(e) => setExpression(e.target.value)}
                maxLength={140}
              />
            </label>
            <label>
              开始日期（可选）
              <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
            </label>
            <label>
              结束日期（可选）
              <input type="date" value={until} onChange={(e) => setUntil(e.target.value)} />
            </label>
            <label>
              节假日跳过
              <input
                value={skip}
                onChange={(e) => setSkip(e.target.value)}
                placeholder="2027-01-01, 2027-01-02"
              />
            </label>
            <label>
              调休或额外执行
              <input
                value={extra}
                onChange={(e) => setExtra(e.target.value)}
                placeholder="2027-01-03T10:00"
              />
            </label>
          </>
        ) : cadence === 'hourly' ? (
          <label>
            每小时第几分
            <select value={time.slice(3)} onChange={(e) => setTime('00:' + e.target.value)}>
              {Array.from({ length: 60 }, (_, i) => (
                <option key={i} value={String(i).padStart(2, '0')}>
                  {i} 分
                </option>
              ))}
            </select>
          </label>
        ) : (
          <label>
            执行时间
            <input type="time" required value={time} onChange={(e) => setTime(e.target.value)} />
          </label>
        )}
      </div>
      <label>
        执行时区
        <input
          value={tz}
          required
          maxLength={100}
          onChange={(e) => setZone(e.target.value)}
          placeholder="Asia/Shanghai"
        />
      </label>
      {cadence === 'cron' && (
        <small>按所选时区填写，多个日期或时间用逗号分隔。节假日需明确指定，同一时刻只执行一次。</small>
      )}
      <div>
        <button className="btn" type="button" onClick={showTimes}>
          预览下次执行
        </button>
      </div>
      {preview?.key === key && (
        <small role="status">
          {tz} · {preview.value}
        </small>
      )}
      <small>
        时区 {tz}。服务在线时自动执行并使用模型额度，结果发回原会话。会话忙或服务离线时最多顺延{' '}
        {(data.timeouts ?? timeoutDefaults).scheduleGraceMinutes} 分钟。
      </small>
      <div className="between">
        <button type="button" className="btn" disabled={busy} onClick={back}>
          返回列表
        </button>
        <button className="btn primary" disabled={busy || !text.trim() || blocked}>
          保存并启用
        </button>
      </div>
    </form>
  )
}

export default function Schedules({ session }: { session?: string }) {
  const { remote, open, selectRemote } = useUI()
  const [rows, set] = useState<Schedule[]>()
  const [loadError, failLoad] = useState('')
  const [undo, setUndo] = useState<Undo[]>([])
  const [error, fail] = useState('')
  const [busy, wait] = useState(false)
  const [editing, edit] = useState<Schedule>()
  const [version, reload] = useState(0)
  useEffect(() => {
    if (editing || busy) return
    const c = new AbortController()
    let timer: number
    async function read() {
      try {
        const result = await remote.api.request<{ schedules: Schedule[]; undo: Undo[] }>(
          'schedule',
          { action: 'list' },
          c.signal,
        )
        if (!c.signal.aborted) {
          failLoad('')
          set(result.schedules)
          setUndo(result.undo ?? [])
        }
      } catch (e) {
        if (!c.signal.aborted) failLoad(errorMessage(e))
      }
      if (!c.signal.aborted) timer = window.setTimeout(read, 10000)
    }
    void read()
    return () => {
      clearTimeout(timer)
      c.abort()
    }
  }, [remote.api, busy, version, editing])
  async function change(input: object) {
    if (busy) return
    wait(true)
    fail('')
    try {
      await remote.api.request('schedule', input)
      edit(undefined)
      remote.refresh()
    } catch (e) {
      fail(errorMessage(e))
    } finally {
      wait(false)
    }
  }
  const list = rows
    ?.slice()
    .sort(
      (a, b) =>
        Number(b.session === session) - Number(a.session === session) ||
        (a.next ?? Infinity) - (b.next ?? Infinity),
    )
  return (
    <Dialog title={editing ? '编辑定时任务' : '定时任务'}>
      <div className="body stack schedules">
        {editing ? (
          <Editor
            task={editing}
            save={change}
            busy={busy}
            back={() => {
              fail('')
              edit(undefined)
            }}
          />
        ) : (
          <>
            <div className="between">
              <strong>全部任务{rows ? ' · ' + rows.length : ''}</strong>
              <button
                className="icon"
                title="刷新任务"
                onClick={() => {
                  fail('')
                  reload((n) => n + 1)
                }}
              >
                <RefreshCw size={15} />
              </button>
            </div>
            {!!list?.length && <small>新任务请在本人飞书私聊或已授权的编程话题中创建。</small>}
            {undo.map(({ session, revision, label }) => (
              <button
                className="link"
                key={revision}
                disabled={busy}
                onClick={() => change({ action: 'undo', session, revision })}
              >
                撤销{label}
              </button>
            ))}
            {loadError ? (
              <PageState
                kind="error"
                title="定时任务同步失败"
                detail={loadError}
                action={() => {
                  failLoad('')
                  reload((v) => v + 1)
                }}
              />
            ) : (
              !list && !error && <PageState title="正在读取定时任务…" />
            )}
            {list?.length === 0 && (
              <div className="schedule-empty">
                <CalendarClock size={29} />
                <strong>还没有定时任务</strong>
                <p>
                  请在本人飞书私聊或已授权的编程话题中说
                  <br />
                  “每天上午 10 点帮我整理待办”
                </p>
              </div>
            )}
            {list?.map((t) => {
              const s = remote.index?.sessions.find((item) => item.id === t.session)
              const run = t.history[0]
              const running = run?.state === 'running'
              const direct = t.session.startsWith('private:')
              const id = t.id.slice(0, 8)
              const updated = s && scheduleBinding(s) !== t.binding
              const enabled = t.status === 'active'
              const modify = (action: string) =>
                change({
                  action,
                  id: t.id,
                  revision: t.revision,
                  binding: action === 'resume' ? t.binding : undefined,
                })
              return (
                <article className="schedule-card" key={t.id}>
                  <div className="between">
                    <strong>{timingLabel(t.timing)}</strong>
                    <span data-active={enabled}>
                      {running
                        ? '执行中'
                        : enabled
                          ? '已启用'
                          : t.status === 'paused'
                            ? '已暂停'
                            : '已结束'}
                    </span>
                  </div>
                  <small>
                    {t.timing.zone} · #{id}
                  </small>
                  <div className="schedule-text">{t.text}</div>
                  {s ? (
                    <button
                      className="link"
                      onClick={() => {
                        open(null)
                        selectRemote(s.id)
                      }}
                    >
                      {title(s)}
                      <ArrowUpRight size={14} />
                    </button>
                  ) : (
                    <small>{direct ? '本人飞书 · 机器人普通私聊' : '会话不可用'}</small>
                  )}
                  {t.next && (
                    <div>
                      {t.next <= Date.now()
                        ? '已到时间，等待执行'
                        : '下次执行 · ' + display(t.next, t.timing.zone)}
                    </div>
                  )}
                  {updated && <small>会话设置已变化，请编辑并重新确认。</small>}
                  {!!run && (
                    <details>
                      <summary>
                        最近执行 · {scheduleStates[run.state]} · {display(run.at, t.timing.zone)}
                      </summary>
                      {t.history.map((item) => (
                        <small key={item.at}>
                          {display(item.planned, t.timing.zone)} · {scheduleStates[item.state]}{' '}
                          {item.reason}
                        </small>
                      ))}
                    </details>
                  )}
                  <div className="schedule-actions">
                    {enabled && (
                      <button disabled={busy} onClick={() => modify('pause')}>
                        <Pause />
                        暂停
                      </button>
                    )}
                    {!running && t.status === 'paused' && !updated && (
                      <button disabled={busy} onClick={() => modify('resume')}>
                        <Play />
                        恢复
                      </button>
                    )}
                    <button
                      disabled={running || busy}
                      onClick={() => {
                        fail('')
                        edit(t)
                      }}
                    >
                      <Pencil />
                      编辑
                    </button>
                    <button
                      disabled={running || busy}
                      onClick={() => {
                        if (confirm('删除定时任务 #' + id + '？已有会话消息会保留。')) void modify('cancel')
                      }}
                    >
                      <Trash2 />
                      删除
                    </button>
                  </div>
                </article>
              )
            })}
          </>
        )}
        {error && (
          <div role="alert" className="error">
            {error}
          </div>
        )}
      </div>
    </Dialog>
  )
}
