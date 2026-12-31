import { dateLocale, tr } from './i18n.ts'
import { useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import {
  Archive,
  ArchiveRestore,
  CircleAlert,
  Copy,
  Ellipsis,
  LoaderCircle,
  Pencil,
  Pin,
  PinOff,
  ShieldAlert,
  MessageCircleQuestion,
} from 'lucide-react'
import { remoteAgents, platformNames } from '../shared.ts'
import { errorMessage } from './remote.ts'
import type { Entry } from './sessions.ts'
import { MoveActions } from './SidebarOrder.tsx'
import type { RowOrder } from './SidebarOrder.tsx'
import { Brand, useUI } from './ui.tsx'

function relative(time: number) {
  const minutes = Math.floor((Date.now() - time) / 60000)
  if (minutes < 1) return tr('刚刚')
  if (minutes < 60) return minutes + tr(' 分')
  if (minutes < 1440) return Math.floor(minutes / 60) + tr(' 时')
  if (minutes < 10080) return Math.floor(minutes / 1440) + tr(' 天')
  const date = new Date(time)
  return date.getMonth() + 1 + '/' + date.getDate()
}

// Render outside the scrolling list's clip and keep the actions within a narrow viewport.
export function QuickMenu({
  anchor,
  close,
  children,
}: {
  anchor: HTMLElement
  close: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = ref.current!
    const rect = anchor.getBoundingClientRect()
    el.style.left =
      Math.max(8, Math.min(innerWidth - el.offsetWidth - 8, rect.right - el.offsetWidth)) + 'px'
    el.style.top =
      Math.max(
        8,
        rect.bottom + el.offsetHeight + 10 > innerHeight ? rect.top - el.offsetHeight - 4 : rect.bottom + 4,
      ) + 'px'
    el.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true })
    const outside = (e: Event) => {
      if (!el.contains(e.target as Node) && !anchor.contains(e.target as Node)) close()
    }
    function keyboard(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.stopPropagation()
        close()
        anchor.focus({ preventScroll: true })
      }
      if (['ArrowDown', 'ArrowUp'].includes(e.key)) {
        e.preventDefault()
        const buttons = Array.from(el.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
        const i = buttons.findIndex((b) => b === document.activeElement)
        buttons[(i + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus()
      }
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside, true)
    window.addEventListener('keydown', keyboard, true)
    window.addEventListener('resize', close)
    const scrollParent = anchor.closest('.project-list')
    scrollParent?.addEventListener('scroll', close)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', outside, true)
      window.removeEventListener('keydown', keyboard, true)
      window.removeEventListener('resize', close)
      scrollParent?.removeEventListener('scroll', close)
    }
  }, [anchor])
  return (
    <div className="side-menu" ref={ref} onClick={close}>
      {children}
    </div>
  )
}

const labels = {
  idle: '',
  get running() {
    return tr('执行中')
  },
  get failed() {
    return tr('已中断')
  },
  get pending() {
    return tr('待审批')
  },
  get paused() {
    return tr('待恢复')
  },
  get offline() {
    return tr('已离线')
  },
}

export function SessionRow({
  row,
  active,
  cursor,
  select,
  pin,
  pinned,
  flat,
  order,
}: {
  order?: RowOrder
  row: Entry
  active: boolean
  cursor: boolean
  select: () => void
  pin: () => void
  pinned: boolean
  flat: boolean
}) {
  const { data, remote, act, notify, open, copy } = useUI()
  const [menu, show] = useState(false)
  const [busy, setBusy] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const state = row.state
  const status = row.awaitingAnswer ? tr('待回答') : labels[state]
  const running = state === 'running' || state === 'pending'
  const agent = row.agent ? (row.pluginName ?? remoteAgents[row.agent] ?? row.agent) : row.keywords
  const info = [
    row.title,
    row.catalog ? row.project : row.directory,
    agent,
    row.machine,
    row.archived ? tr('已归档') : status,
    ...row.links.map((p) => tr(platformNames[p])),
    new Date(row.updated).toLocaleString(dateLocale()),
  ]
    .filter(Boolean)
    .join(' · ')
  async function archive() {
    if (busy) return
    if (!row.archived) {
      const warning = [
        row.links.length ? tr('归档将解除本会话的办公平台接力。') : '',
        row.remote && !data.runtime ? tr('归档将结束远程 Agent 进程，原生历史的可见性也可能改变。') : '',
      ].join('')
      if (warning && !window.confirm(warning + tr('确定归档「') + row.title + '」？')) return
    }
    setBusy(true)
    try {
      if (row.remote) {
        const result = await remote.api.request<{ id?: string }>('action', {
          id: row.id,
          action: row.archived ? 'resume' : 'archive',
        })
        remote.refresh()
        if (result.id && result.id !== row.id) return notify(tr('已恢复到新会话，请在项目中打开'))
      } else if (!(await act('update', { id: row.id, archived: !row.archived }))) return
      notify(row.archived ? tr('已恢复会话') : tr('已归档，可在筛选中的「归档」查看'))
    } catch (e) {
      notify(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div
      className="session-line"
      {...order?.bind}
      data-active={active || undefined}
      data-cursor={cursor || undefined}
      data-open={menu || undefined}
      onContextMenu={(e) => {
        e.preventDefault()
        show(true)
      }}
    >
      <button
        className="inbox-row"
        aria-current={active ? 'true' : undefined}
        title={info}
        onClick={select}
      >
        <span className="session-indicator">
          {state === 'pending' ? (
            row.awaitingAnswer ? (
              <MessageCircleQuestion size={14} aria-label={tr('待回答')} />
            ) : (
              <ShieldAlert size={14} aria-label={tr('待审批')} />
            )
          ) : running || busy ? (
            <LoaderCircle className="spin" size={13} aria-label={tr('执行中')} />
          ) : state === 'failed' ? (
            <CircleAlert size={13} aria-label={tr('已中断')} />
          ) : null}
        </span>
        <span className="session-caption">
          <span>{row.title}</span>
          {flat && (
            <small>
              {row.agent ? row.project + ' · ' : ''}
              {agent}
              {row.catalog && ' · ' + row.machine}
            </small>
          )}
        </span>
        {!flat && !row.agent && !row.title.includes(agent) && <small className="row-bot">{agent}</small>}
        {row.links.map((p) => (
          <Brand key={p} size={12} p={p} />
        ))}
        {!!row.queuedCount && (
          <em>
            {row.queuePaused ? tr('暂停') : tr('排队')} {row.queuedCount}
          </em>
        )}
        {row.archived ? (
          <small>{tr('已归档')}</small>
        ) : state === 'pending' ? (
          <em>{status}</em>
        ) : state === 'paused' || state === 'offline' ? (
          <small>{labels[state]}</small>
        ) : null}
        <time dateTime={new Date(row.updated).toISOString()}>{relative(row.updated)}</time>
      </button>
      <button
        ref={button}
        className="side-icon session-more"
        aria-label={tr('会话操作 · ') + row.title}
        aria-expanded={menu}
        title={tr('会话操作')}
        onClick={() => show(!menu)}
      >
        <Ellipsis size={16} />
      </button>
      {menu && button.current && (
        <QuickMenu anchor={button.current} close={() => show(false)}>
          <small>
            {agent} · {row.project}
          </small>
          {!row.archived && (
            <button onClick={pin}>
              {pinned ? <PinOff /> : <Pin />}
              {pinned ? tr('取消置顶') : tr('置顶会话')}
            </button>
          )}
          <MoveActions order={order} />
          {!row.catalog && (!row.remote || data.runtime) && (
            <button
              disabled={row.remote && running}
              onClick={() =>
                open({ type: 'rename', target: { id: row.id, title: row.title, remote: row.remote } })
              }
            >
              <Pencil />
              {tr('重命名')}
            </button>
          )}
          {!row.catalog && (
            <button onClick={() => copy(row.id)}>
              <Copy />
              {tr('复制会话 ID')}
            </button>
          )}
          {!row.catalog && (!row.remote || data.runtime || row.archived || state !== 'offline') && (
            <button disabled={busy || running || (!row.archived && !!row.queuedCount)} onClick={archive}>
              {row.archived ? <ArchiveRestore /> : <Archive />}
              {row.archived ? tr('恢复会话') : tr('归档会话')}
            </button>
          )}
        </QuickMenu>
      )}
    </div>
  )
}
