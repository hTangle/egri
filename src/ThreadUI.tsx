import { Pictures } from './Pictures.tsx'
import { useState } from 'react'
import type { ReactNode } from 'react'
import {
  ChevronRight,
  Copy,
  Ellipsis,
  FolderGit2,
  Globe,
  Link2,
  MessageSquareText,
  PanelRight,
  SlidersHorizontal,
} from 'lucide-react'
import { brand, platformNames } from '../shared.ts'
import type { Platform, RemoteSession } from '../shared.ts'
import { Brand, useUI, time } from './ui.tsx'

export type PanelProps = { menu: ReactNode; detail: boolean; showDetail: (v: boolean) => void }

export function ThreadBar({
  id,
  title,
  status,
  tone,
  project,
  location,
  channel,
  menu,
  detail,
  showDetail,
  settings,
  sync,
  extra,
  children,
  rename,
}: PanelProps & {
  id: string
  title: string
  status: string
  tone: 'ok' | 'warn' | 'off' | 'busy'
  project?: string
  channel?: Platform
  location: string
  settings?: () => void
  sync?: () => void
  extra?: ReactNode
  children?: ReactNode
  rename?: () => void
}) {
  const [more, show] = useState(false)
  const { copy } = useUI()
  return (
    <header className="thread-bar">
      {menu}
      <div className="thread-name">
        <div>
          {rename ? (
            <button title="重命名" onClick={rename}>
              {title}
            </button>
          ) : (
            <h3>{title}</h3>
          )}
          <span className={'signal ' + tone}>
            <i />
            {status}
          </span>
        </div>
        <small title={location}>
          {project ? <FolderGit2 size={14} /> : <MessageSquareText size={14} />}
          {channel ? platformNames[channel] + '来信' : project || '智能体会话'}
          <ChevronRight size={13} />
          <span>{location}</span>
        </small>
      </div>
      <div className="toolbar">
        {sync && (
          <button className="btn sync" onClick={sync} title="同步会话">
            <Link2 size={16} />
            <span>同步会话</span>
          </button>
        )}
        {extra}
        {settings && (
          <button className="icon bar-settings" title="会话设置" onClick={settings}>
            <SlidersHorizontal size={17} />
          </button>
        )}
        <button className="icon" title="更多操作" aria-expanded={more} onClick={() => show(!more)}>
          <Ellipsis size={19} />
        </button>
        <div className="separator" />
        <button className="icon" title="会话详情" aria-pressed={detail} onClick={() => showDetail(!detail)}>
          <PanelRight size={18} />
        </button>
        {more && (
          <>
            <div className="dismiss" onClick={() => show(false)} />
            <div className="popover" onClick={() => show(false)}>
              {settings && (
                <button onClick={settings}>
                  <SlidersHorizontal />
                  会话设置
                </button>
              )}
              <button onClick={() => copy(id)}>
                <Copy />
                复制会话 ID
              </button>
              {children}
            </div>
          </>
        )}
      </div>
    </header>
  )
}

export function SyncStatus({
  inbox,
  topics,
  links,
  manage,
}: {
  inbox?: Platform
  topics?: RemoteSession['topics']
  links: { platform: Platform; group?: boolean }[]
  manage: () => void
}) {
  const { data } = useUI()
  return (
    <section className="sync-status">
      <div className="section-title">
        <h4>{inbox ? '消息来源' : '同步渠道'}</h4>
        <button className="link" onClick={manage}>
          {inbox ? '查看接入' : links.length ? '管理' : topics ? '设置同步' : '关联平台'}
        </button>
      </div>
      {!inbox && (
        <div className="channel">
          <Globe size={17} /> {brand.name} 网页 <span>当前</span>
        </div>
      )}
      {inbox && !links.length && (
        <div className="channel">
          <Brand p={inbox} size={17} />
          {platformNames[inbox]}机器人<span>已解绑</span>
        </div>
      )}
      {links.map((l) => (
        <div className="channel" key={l.platform}>
          <Brand p={l.platform} size={17} />
          {platformNames[l.platform]}
          {l.group ? '群聊' : topics?.[l.platform] ? '本人话题' : '私聊'}
          <span
            className={
              data.platforms[l.platform] === 'online' &&
              topics?.[l.platform] !== 'failed' &&
              topics?.[l.platform] !== 'unknown' &&
              topics?.[l.platform] !== 'retrying'
                ? 'connected'
                : ''
            }
          >
            {topics?.[l.platform] === 'retrying'
              ? '等待重试'
              : data.platforms[l.platform] !== 'online'
                ? '离线'
                : inbox
                  ? '已连接'
                  : topics?.[l.platform] === 'waiting'
                    ? '等待新消息'
                    : topics?.[l.platform] === 'unknown'
                      ? '送达待核对'
                      : topics?.[l.platform] === 'failed'
                        ? '投递失败'
                        : '已同步'}
          </span>
        </div>
      ))}
    </section>
  )
}
export function UserText({
  turnId,
  session,
  imageIds,
  body,
  source,
  at,
  queued,
  scheduled,
  steered,
}: {
  turnId?: string
  body: string
  imageIds?: string[]
  session?: string
  source?: Platform | 'web'
  at: number
  steered?: boolean
  queued?: boolean
  scheduled?: boolean
}) {
  return (
    <div className="me" data-turn-id={turnId}>
      {imageIds?.length && session ? <Pictures ids={imageIds} session={session} /> : null}
      <div className="bubble">{body}</div>
      <div className="source">
        {source && source !== 'web' && (
          <>
            <Brand p={source} size={14} />
            来自 {platformNames[source]}
            <span>·</span>
          </>
        )}
        {scheduled ? '定时执行 · ' : steered ? '本轮追加 · ' : queued ? '排队中 · ' : ''}
        {time(at)}
      </div>
    </div>
  )
}

// A reviewed draft has a server revision and fallback text.
export function useDraft(key: string, saved?: string) {
  const { drafts } = useUI()
  const [, redraw] = useState(0)
  const text = drafts.get(key) ?? saved ?? ''
  function write(value: string | ((old: string) => string)) {
    const next = typeof value === 'string' ? value : value(drafts.get(key) ?? saved ?? '')
    if (next || saved !== undefined) drafts.set(key, next)
    else drafts.delete(key)
    redraw((n) => n + 1)
  }
  return [text, write] as const
}
