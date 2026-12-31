import { dateLocale, tr } from './i18n.ts'
import { brand } from '../shared.ts'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Bell, BellRing, CircleCheck, CircleAlert } from 'lucide-react'
import { Dialog, useUI } from './ui.tsx'
import type { TaskDelivery } from '../server/task-push.ts'
import type { TaskNotice } from '../server/task-notices.ts'
import './task-notices.css'

const path = '/api/task-notices'
const systemKey = 'egri.task-notifications'
const supported = window.isSecureContext && 'Notification' in window
function enabled() {
  try {
    return supported && Notification.permission === 'granted' && localStorage.getItem(systemKey) === 'on'
  } catch {
    return false
  }
}

function noticeLabel(item: TaskNotice) {
  const label = item.again ? item.label.replace(/^仍待处理 · /, '') : item.label
  return item.again ? tr('仍待处理 · {0}', tr(label)) : tr(label)
}

const pushModes = {
  get off() {
    return tr('关闭')
  },
  get attention() {
    return tr('仅失败和待处理')
  },
  get all() {
    return tr('进度、待处理和结果')
  },
}
function PrivatePush({ delivery, refresh }: { delivery: TaskDelivery; refresh: () => void }) {
  const { notify } = useUI()
  const [mode, choose] = useState(delivery.mode)
  const [busy, save] = useState(false)
  async function apply() {
    save(true)
    try {
      const response = await fetch(path + '/feishu', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode, revision: delivery.revision }),
      })
      if (response.ok)
        notify(mode === 'off' ? tr('飞书私聊提醒已关闭') : tr('飞书私聊提醒已开启，仅发送新动态'))
      else notify((await response.json()).error || tr('未能保存私聊提醒设置'))
    } catch {
      notify(tr('保存失败，请检查网络后重试'))
    } finally {
      refresh()
      save(false)
    }
  }
  return (
    <section className="private-push" aria-label={tr('飞书私聊提醒')}>
      <div className="between">
        <strong>{tr('飞书私聊提醒')}</strong>
        <small>{delivery.changed ? tr('已暂停') : pushModes[delivery.mode]}</small>
      </div>
      {delivery.changed && <small>{tr('接入或账号已变化，请核对绑定后重新开启。')}</small>}
      {delivery.available ? (
        <>
          <small>
            {tr(
              '网页关闭后仍会通知本人。选择「进度、待处理和结果」会发送任务标题和结果摘录，已同步飞书的任务不重复发送。',
            )}
          </small>
          <div className="push-choice">
            <select
              aria-label={tr('私聊提醒范围')}
              value={mode}
              disabled={busy}
              onChange={(e) => choose(e.target.value as TaskDelivery['mode'])}
            >
              {Object.entries(pushModes).map(([key, title]) => (
                <option key={key} value={key}>
                  {title}
                </option>
              ))}
            </select>
            <button
              className="btn primary"
              disabled={busy || (!delivery.changed && mode === delivery.mode)}
              onClick={apply}
            >
              {busy ? tr('保存中…') : tr('保存设置')}
            </button>
          </div>
          {delivery.last && (
            <small>
              {tr('最近投递 ·')} {new Date(delivery.last.at).toLocaleString(dateLocale())} ·{' '}
              {delivery.last.state === 'sent'
                ? tr('已送达')
                : delivery.last.state === 'failed'
                  ? tr('失败')
                  : tr('未确认')}
            </small>
          )}
        </>
      ) : (
        <>
          <small>{tr('请在「平台接入」关联本人飞书账号，并启用自动回复的个人助手。')}</small>
          {delivery.changed && (
            <button className="link" disabled={busy} onClick={apply}>
              {tr('关闭私聊提醒')}
            </button>
          )}
        </>
      )}
    </section>
  )
}

export default function TaskNotices() {
  const { go, selectRemote, notify } = useUI()
  const [minutes, setMinutes] = useState<number>()
  const [saving, setSaving] = useState(false)
  const [delivery, setDelivery] = useState<TaskDelivery>()
  const [items, setItems] = useState<TaskNotice[]>([])
  const [opened, open] = useState(false)
  const refresh = useRef(() => {})
  function showNotices() {
    open(true)
    refresh.current()
  }
  useEffect(() => {
    window.addEventListener('egri:open-notices', showNotices)
    return () => window.removeEventListener('egri:open-notices', showNotices)
  }, [])
  const [loaded, ready] = useState(false)
  const [offline, disconnect] = useState(false)
  const [system, setSystem] = useState(enabled)
  const unread = items.filter((t) => !t.read)

  useEffect(() => {
    const title = document.title
    if (unread.length) document.title = '(' + unread.length + ') ' + title
    return () => {
      document.title = title
    }
  }, [unread.length])

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let busy = false,
      again = false
    let known = new Set<string>()
    let reminder: number | undefined
    let retry: number | undefined
    let stream: EventSource | undefined
    async function load() {
      if (signal.aborted) return
      if (busy) {
        again = true
        return
      }
      busy = true
      try {
        const res = await fetch(path, { signal, cache: 'no-store' })
        if (res.status === 401 || res.status === 403) {
          window.clearTimeout(reminder)
          setItems([])
          open(false)
          stream?.close()
          return
        }
        if (!res.ok) throw Error()
        const {
          items: next,
          delivery,
          followMinutes,
          serverNow,
        } = (await res.json()) as {
          followMinutes?: number
          serverNow: number
          items: TaskNotice[]
          delivery?: TaskDelivery
        }
        if (signal.aborted) return
        window.clearTimeout(reminder)
        const due = next.reduce((t, item) => Math.min(t, item.remindAt ?? Infinity), Infinity)
        if (Number.isFinite(due) && Number.isFinite(serverNow))
          reminder = window.setTimeout(() => void load(), Math.max(250, due - serverNow))
        setMinutes(followMinutes)
        setDelivery(delivery)
        setItems(next)
        ready(true)
        disconnect(false)
        const fresh = next.filter((t) => !t.read && !known.has(t.id))
        known = new Set(next.map((t) => t.id))
        const latest = fresh.find((t) => t.kind !== 'done') ?? fresh[0]
        if (!latest) return
        if (document.hidden && enabled()) {
          try {
            const n = new Notification(brand.name + ' · ' + noticeLabel(latest), {
              icon: brand.icon,
              body: tr('请打开工作台查看任务提醒。'),
              tag: 'egri-' + latest.id,
            })
            n.onclick = () => {
              window.focus()
              open(true)
              n.close()
            }
          } catch {
            setSystem(false)
          }
        }
      } catch {
        if (!signal.aborted) {
          disconnect(true)
          if (retry === undefined) retry = window.setTimeout(connect, 8000)
        }
      } finally {
        busy = false
        if (again) {
          again = false
          void load()
        }
      }
    }
    function connect() {
      window.clearTimeout(retry)
      retry = undefined
      stream?.close()
      if (signal.aborted) return
      stream = new EventSource(path + '/events')
      stream.onmessage = () => {
        window.dispatchEvent(new Event('egri-task-change'))
        void load()
      }
      stream.onerror = () => {
        disconnect(true)
        if (stream?.readyState === EventSource.CLOSED && retry === undefined && !signal.aborted)
          retry = window.setTimeout(connect, 8000)
      }
    }
    function resume() {
      if (!document.hidden) void load()
    }
    refresh.current = load
    connect()
    window.addEventListener('online', connect)
    document.addEventListener('visibilitychange', resume)
    window.addEventListener('pageshow', resume)
    return () => {
      controller.abort()
      window.clearTimeout(reminder)
      window.clearTimeout(retry)
      stream?.close()
      window.removeEventListener('online', connect)
      window.removeEventListener('pageshow', resume)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [])
  async function acknowledge(rows: TaskNotice[]) {
    try {
      const ids = rows.map((t) => t.id)
      for (let i = 0; i < ids.length; i += 500) {
        const res = await fetch(path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids: ids.slice(i, i + 500) }),
        })
        if (!res.ok) throw Error()
      }
      refresh.current()
    } catch {
      notify(tr('未能保存已读状态，请稍后再试'))
    }
  }
  async function follow(value: number) {
    setSaving(true)
    try {
      const res = await fetch(path + '/follow', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ minutes: value }),
      })
      if (!res.ok) throw Error()
      setMinutes(value)
      refresh.current()
    } catch {
      notify(tr('未能保存跟进提醒，请稍后再试'))
    } finally {
      setSaving(false)
    }
  }
  function visit(item: TaskNotice) {
    if (!item.read) void acknowledge([item])
    open(false)
    if (item.target) selectRemote(item.target)
    else go('tasks', item.row)
  }
  async function toggle() {
    try {
      if (!system && (await Notification.requestPermission()) !== 'granted') {
        notify(tr('未获系统通知权限，工作台内仍会提醒'))
        return
      }
      localStorage.setItem(systemKey, system ? 'off' : 'on')
      setSystem(!system)
    } catch {
      notify(tr('此浏览器无法启用系统通知'))
    }
  }
  return (
    <>
      <button
        className="task-bell"
        aria-label={tr('任务提醒')}
        aria-haspopup="dialog"
        data-hint={unread.length ? tr('任务提醒 · ') + unread.length + tr(' 条未读') : tr('任务提醒')}
        onClick={showNotices}
      >
        {unread.length ? <BellRing size={18} /> : <Bell size={18} />}
        {!!unread.length && <b>{unread.length > 99 ? '99+' : unread.length}</b>}
      </button>
      {opened &&
        createPortal(
          <Dialog className="task-notices-dialog" title={tr('任务提醒')} onDismiss={() => open(false)}>
            <div className="body stack task-notices">
              <div className="between">
                <b>
                  {!loaded
                    ? tr('正在读取提醒…')
                    : unread.length
                      ? unread.length + tr(' 条未读')
                      : tr('暂无未读')}
                </b>
                <button className="link" disabled={!unread.length} onClick={() => void acknowledge(unread)}>
                  {tr('全部已读')}
                </button>
              </div>
              {offline && <small role="status">{tr('提醒连接中断，正在重连…')}</small>}
              <div className="notice-list">
                {items.map((item) => {
                  const Icon =
                    item.kind === 'done' ? CircleCheck : item.kind === 'failed' ? CircleAlert : Bell
                  return (
                    <button
                      key={item.id}
                      data-kind={item.kind}
                      data-read={item.read}
                      onClick={() => visit(item)}
                    >
                      <Icon size={18} />
                      <span>
                        <strong>{noticeLabel(item)}</strong>
                        <small>{item.title}</small>
                      </span>
                      <time>
                        {new Date(item.at).toLocaleString(dateLocale(), {
                          month: 'numeric',
                          day: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </time>
                    </button>
                  )
                })}
                {loaded && !items.length && !offline && (
                  <p className="muted">{tr('任务完成、失败或需要你处理时，会在这里提醒。')}</p>
                )}
              </div>
              <small>{tr('保留最近 30 天的任务动态，已处理的审批和过期步骤会自动移除。')}</small>
              {minutes !== undefined && (
                <section className="private-push">
                  <div className="between">
                    <strong>{tr('助手跟进')}</strong>
                    <select
                      aria-label={tr('跟进提醒')}
                      value={minutes}
                      disabled={saving}
                      onChange={(e) => void follow(Number(e.target.value))}
                    >
                      <option value="0">{tr('关闭')}</option>
                      <option value="15">{tr('15 分钟后')}</option>
                      <option value="60">{tr('1 小时后')}</option>
                      <option value="240">{tr('4 小时后')}</option>
                    </select>
                  </div>
                  <small>
                    {tr(
                      '交接任务已读后仍待验证、核对、回复或修复时，工作台再提醒一次。更改设置会清除正在等待的跟进。',
                    )}
                  </small>
                </section>
              )}
              {delivery && (
                <PrivatePush
                  key={delivery.revision}
                  delivery={delivery}
                  refresh={() => refresh.current()}
                />
              )}
              {supported ? (
                <div className="between">
                  <small>{tr('网页在后台时，系统通知只显示状态。')}</small>
                  <button className="link" onClick={toggle}>
                    {system ? tr('关闭') : tr('开启')}
                    {tr('系统通知')}
                  </button>
                </div>
              ) : (
                <small>{tr('当前浏览器不支持系统通知。你仍可通过飞书接收提醒。')}</small>
              )}
            </div>
          </Dialog>,
          document.body,
        )}
    </>
  )
}
