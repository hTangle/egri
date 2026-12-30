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
import { useUI } from './ui.tsx'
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
    ['chat', '会话', MessagesSquare],
    ['tasks', '任务中心', ListChecks],
    ['bots', '智能体', Bot],
    ['channels', '平台接入', Layers],
    ['usage', 'Token 统计', ChartColumn],
    ['members', '成员权限', Users],
  ] as const
  const captions = {
    chat: '会话',
    tasks: '任务',
    bots: '智能体',
    channels: '接入',
    usage: '用量',
    members: '成员',
  }
  const [menu, setMenu] = useState(false)
  const devices =
    (remote.index?.machines.length || 0) +
    (remote.index?.peers?.devices.filter((d) => d.online).length || 0)
  const me = data.me
  const connection = remote.error
    ? '设备连接异常'
    : data.runtime && !remote.index?.peers?.devices.length
      ? '本机直连'
      : devices
        ? devices + ' 台设备在线'
        : data.worker || '运行设备'
  useEffect(() => {
    function close(e: KeyboardEvent) {
      if (e.key === 'Escape') setMenu(false)
    }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [])
  return (
    <div className="mast">
      <button className="nav-switch" title="导航" aria-expanded={menu} onClick={() => setMenu(!menu)}>
        <Menu size={20} />
      </button>
      <button
        className="egri-brand"
        aria-label={brand.name + ' 首页'}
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
      <div className={'tabs-main ' + (menu ? 'shown' : '')} role="navigation" aria-label="主导航">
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
                <span className="review-count" aria-label="待审核" title="群写入申请">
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
            运行设备
          </button>
        )}
      </div>
      <div className="mast-tools">
        {data.runtime && !data.demo && me.role === 'admin' && me.id === 'admin' && <TaskNotices />}
        {data.demo && (
          <button className="demo-tag" title="演示环境说明" onClick={() => open({ type: 'account' })}>
            演示<span>环境</span>
          </button>
        )}
        {development(me) && (
          <button
            className="machines"
            title="运行设备"
            aria-label="运行设备"
            data-hint={'运行设备 · ' + connection}
            onClick={() => open({ type: 'workers' })}
          >
            <Server size={16} />
            <span>{connection}</span>
            <i data-online={!!(devices || data.worker) && !remote.error} />
          </button>
        )}
        <button
          className="preferences-open"
          aria-label="设置中心"
          data-hint="设置中心"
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
          title="个人账号"
          aria-label="个人账号"
          data-hint={'个人账号 · ' + me.name}
          onClick={() => open({ type: 'account' })}
        >
          <i>{me.name[0]}</i>
          <span>{me.name}</span>
          <ChevronsUpDown size={14} />
        </button>
      </div>
      {page === 'chat' && (
        <button className="small-inbox" aria-label="切换会话" aria-expanded={left} onClick={toggle}>
          <MessagesSquare size={18} />
          会话
        </button>
      )}
    </div>
  )
}

export function Reveal({ show }: { show: () => void }) {
  return (
    <button className="icon reveal" title="展开会话列表" onClick={show}>
      <PanelLeftOpen size={18} />
    </button>
  )
}
