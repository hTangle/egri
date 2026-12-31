import { tr } from './i18n.ts'
import { useEffect, useState } from 'react'
import {
  Bot,
  ChartColumn,
  ChevronsUpDown,
  Layers,
  ListChecks,
  Menu,
  MessagesSquare,
  PanelLeftOpen,
  Settings,
  Server,
  Users,
} from 'lucide-react'
import TaskNotices from './TaskNotices.tsx'
import { accountName, useUI } from './ui.tsx'
import { brand, development, type Snapshot } from '../shared.ts'
import type { Page } from './ui.tsx'
export function canNavigate(p: unknown, data: Snapshot): p is Page {
  switch (p) {
    case 'tasks':
      return !!data.runtime && !data.demo && data.me.role === 'admin' && data.me.id === 'admin'
    case 'usage':
      return !data.demo && data.me.role === 'admin' && data.me.id === 'admin'
    case 'members':
      return data.me.role === 'admin'
    default:
      return p === 'chat' || p === 'bots' || p === 'channels'
  }
}
type NavigationProps = { page: Page; left: boolean; toggle: () => void }
export function Navigation({ page, left, toggle }: NavigationProps) {
  const { data, open, go, remote } = useUI()
  const tabs = [
    ['chat', tr('会话'), MessagesSquare],
    ['tasks', tr('任务中心'), ListChecks],
    ['bots', tr('智能体'), Bot],
    ['channels', tr('平台接入'), Layers],
    ['usage', tr('Token 统计'), ChartColumn],
    ['members', tr('成员权限'), Users],
  ] as const
  const captions = {
    chat: tr('会话'),
    tasks: tr('任务'),
    bots: tr('智能体'),
    channels: tr('接入'),
    usage: tr('用量'),
    members: tr('成员'),
  }
  const [menu, setMenu] = useState(false)
  const devices =
    (remote.index?.machines.length || 0) +
    (remote.index?.peers?.devices.filter((d) => d.online).length || 0)
  const me = data.me
  const connection = remote.error
    ? tr('设备连接异常')
    : data.runtime && !remote.index?.peers?.devices.length
      ? tr('本机直连')
      : devices
        ? devices + tr(' 台设备在线')
        : data.worker || tr('运行设备')
  useEffect(() => {
    function close(e: KeyboardEvent) {
      if (e.key === 'Escape') setMenu(false)
    }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [])
  return (
    <div className="mast">
      <button className="nav-switch" title={tr('导航')} aria-expanded={menu} onClick={() => setMenu(!menu)}>
        <Menu size={20} />
      </button>
      <button
        className="egri-brand"
        aria-label={brand.name + tr(' 首页')}
        title={brand.name}
        onClick={() => {
          setMenu(false)
          go('chat')
        }}
      >
        <img alt="" src={brand.icon} />
        <span>{brand.name}</span>
      </button>
      {menu && <div className="dismiss" onClick={() => setMenu(false)} />}
      <div className={'tabs-main ' + (menu ? 'shown' : '')} role="navigation" aria-label={tr('主导航')}>
        {tabs.map(([p, text, Icon]) =>
          !canNavigate(p, data) ? null : (
            <button
              key={p}
              aria-label={text}
              data-hint={text}
              aria-current={page === p ? 'page' : undefined}
              onClick={() => {
                if (p === 'chat' && !left && innerWidth > 800) toggle()
                go(p)
                setMenu(false)
              }}
            >
              <Icon size={19} />
              <span className="rail-caption" aria-hidden="true">
                {captions[p]}
              </span>
              <span className="nav-text">{text}</span>
              {p === 'channels' && !!data.groupPending && (
                <span className="review-count" aria-label={tr('待审核')} title={tr('群写入申请')}>
                  {data.groupPending}
                </span>
              )}
            </button>
          ),
        )}
        {development(me) && (
          <button
            className="mobile-devices"
            onClick={() => {
              setMenu(false)
              open({ type: 'workers' })
            }}
          >
            <Server size={17} />
            {tr('运行设备')}
          </button>
        )}
      </div>
      <div className="mast-tools">
        {data.runtime && !data.demo && me.role === 'admin' && me.id === 'admin' && <TaskNotices />}
        {data.demo && (
          <button className="demo-tag" title={tr('演示环境说明')} onClick={() => open({ type: 'account' })}>
            {tr('演示')}
          </button>
        )}
        {development(me) && (
          <button
            className="machines"
            title={tr('运行设备')}
            aria-label={tr('运行设备')}
            data-hint={tr('运行设备 · ') + connection}
            onClick={() => open({ type: 'workers' })}
          >
            <Server size={16} />
            <span>{connection}</span>
            <i data-online={!!(devices || data.worker) && !remote.error} />
          </button>
        )}
        <button
          className="preferences-open"
          aria-label={tr('设置中心')}
          data-hint={tr('设置中心')}
          aria-haspopup="dialog"
          onClick={() => {
            setMenu(false)
            open({ type: 'preferences' })
          }}
        >
          <Settings size={18} />
        </button>
        <button
          className="profile"
          title={tr('个人账号')}
          aria-label={tr('个人账号')}
          data-hint={tr('个人账号 · ') + accountName(me)}
          onClick={() => open({ type: 'account' })}
        >
          <i>{accountName(me)[0]}</i>
          <span>{accountName(me)}</span>
          <ChevronsUpDown size={14} />
        </button>
      </div>
      {page === 'chat' && (
        <button className="small-inbox" aria-label={tr('切换会话')} aria-expanded={left} onClick={toggle}>
          <MessagesSquare size={18} />
          {tr('会话')}
        </button>
      )}
    </div>
  )
}

export function Reveal({ show }: { show: () => void }) {
  return (
    <button className="icon reveal" title={tr('展开会话列表')} onClick={show}>
      <PanelLeftOpen size={18} />
    </button>
  )
}
