import { dateLocale, tr } from './i18n.ts'
import { createContext, useContext, useEffect, useRef } from 'react'
import type { ReactNode } from 'react'
import { Bot as Robot, X, Check, Copy } from 'lucide-react'
import { agents, platformNames } from '../shared.ts'
import type {
  Agent,
  Bot,
  Change,
  Member,
  Platform,
  Snapshot,
  GroupRequest,
  RemoteAgent,
} from '../shared.ts'
import type { useRemoteIndex } from './remote.ts'
import openai from '@lobehub/icons-static-svg/icons/openai.svg'
import claude from '@lobehub/icons-static-svg/icons/claude-color.svg'

export type NewSessionOptions = {
  device?: string
  bot?: boolean
  directory?: string
  agent?: RemoteAgent
  history?: boolean
}

export type Modal =
  | { type: 'schedules'; session?: string }
  | { type: 'memories'; bot: Bot }
  | { type: 'groupReview'; request: GroupRequest }
  | { type: 'handoff'; ref: string; id: string; text: string; from: 'task' | 'answer' | 'question' }
  | { type: 'sources'; id: string }
  | { type: 'analyze'; directory: string; path: string }
  | { type: 'settings'; id: string; custom?: boolean }
  | ({ type: 'new' } & NewSessionOptions)
  | { type: 'botAction'; origin?: string; id: string; answer?: string }
  | { type: 'rename'; target?: { id: string; title: string; remote: boolean } }
  | { type: 'preferences' | 'account' | 'sync' | 'install' | 'workers' }
  | { type: 'remote'; view: 'settings' | 'sync' | 'snapshots' | 'workspace' | 'extensions'; id: string }
  | { type: 'bot'; bot?: Bot; platform?: Platform; groups?: boolean; capabilities?: boolean }
  | { type: 'team'; id: string; answer?: string }
  | { type: 'member'; member?: Member }
  | { type: 'diff'; file: Change }
  | { type: 'bindSelf'; platform: Platform }
  | { type: 'platform'; platform: Platform; botId?: string }
export type Page = 'tasks' | 'chat' | 'bots' | 'members' | 'channels' | 'usage'
export type ActionResult = {
  privateQuestion?: string
  privateReply?: string
  id?: string
  token?: string
  response?: string
  ok?: boolean
}
type Context = {
  data: Snapshot
  open: (m: Modal | null) => void
  select: (id: string) => void
  selectRemote: (id: string) => void
  remote: ReturnType<typeof useRemoteIndex>
  returnView?: import('./workspace-update.ts').ReturnView
  drafts: Map<string, string>
  pictureDrafts: Map<string, File[]>
  go: (p: Page, work?: string) => void
  notify: (text: string) => void
  act: (path: string, input: unknown) => Promise<ActionResult | undefined>
  copy: (v: string) => Promise<void>
  install: () => void
}
export const UI = createContext<Context>(null!)
export const useUI = () => useContext(UI)
export function accountName(member: { id: string; name: string }) {
  return member.id === 'admin' && member.name === '管理员' ? tr('管理员') : member.name
}

export function Logo({ agent, size = 20 }: { agent?: Agent; size?: number }) {
  return agent ? (
    <img width={size} height={size} alt={agents[agent]} src={agent === 'claude' ? claude : openai} />
  ) : (
    <Robot size={size} color="var(--brand)" />
  )
}

export function Brand({ p, size = 20 }: { p: Platform; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" role="img" aria-label={tr(platformNames[p])}>
      <path fill="#00d6b9" d="M4 2c-1 7 3 14 12 17l7-7C12 13 7 8 4 2Z" />
      <path fill="#3370ff" d="M2 12c4 5 12 6 17 5l4 5C12 33 3 24 2 12" />
      <path fill="#14c3fa" d="M5 27c8 1 12-11 16-18 2-4 6-5 10-2-7 0-4 22-19 22-3 0-5-1-7-2Z" />
    </svg>
  )
}
export function CopyButton({ text, label }: { text: string; label?: string }) {
  const { copy } = useUI()
  return (
    <button type="button" title={tr('复制')} className={label ? 'btn' : 'icon'} onClick={() => copy(text)}>
      <Copy size={15} />
      {label}
    </button>
  )
}
export function Dialog({
  title,
  children,
  className,
  wide = false,
  drawer = false,
  onDismiss,
}: {
  title: string
  children: ReactNode
  className?: string
  wide?: boolean
  drawer?: boolean
  onDismiss?: () => void
}) {
  const { open } = useUI()
  const dismiss = onDismiss ?? (() => open(null))
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const el = ref.current!
    el.showModal()
    return () => el.close()
  }, [])
  return (
    <dialog
      className={[drawer ? 'asset-drawer' : wide ? 'wide' : '', className].filter(Boolean).join(' ')}
      aria-label={title}
      ref={ref}
      onCancel={(e) => {
        e.stopPropagation()
        dismiss()
      }}
      onClick={(e) => {
        if (e.target === ref.current) dismiss()
      }}
    >
      <div className="dialog-content">
        <div className="dialog-title">
          <h3>{title}</h3>
          <button type="button" className="icon" title={tr('关闭')} onClick={dismiss}>
            <X size={18} />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  )
}
export function Badge({ state, children }: { state?: 'ok' | 'warn' | 'gray'; children: ReactNode }) {
  return (
    <span className={'badge ' + (state ?? '')}>
      <i />
      {children}
    </span>
  )
}
export function Toggle({
  label,
  on,
  change,
}: {
  label: string
  on: boolean
  change: (b: boolean) => void
}) {
  return (
    <button
      type="button"
      className={'toggle ' + (on ? 'on' : '')}
      role="switch"
      aria-label={label}
      aria-checked={on}
      onClick={() => change(!on)}
    >
      <span>{on && <Check size={11} />}</span>
    </button>
  )
}
export function Paste({ value }: { value: string }) {
  return (
    <div className="paste">
      <code>{value}</code>
      <CopyButton text={value} />
    </div>
  )
}
export function Stats({ changes }: { changes: Change[] }) {
  return (
    <span className="stats">
      <b>+{changes.reduce((a, c) => a + c.added, 0)}</b>
      <b>−{changes.reduce((a, c) => a + c.removed, 0)}</b>
    </span>
  )
}
export const time = (ms: number) =>
  new Date(ms).toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit', hour12: false })
export const platformStatus = {
  get online() {
    return tr('已连接')
  },
  get offline() {
    return tr('未接入')
  },
  get connecting() {
    return tr('连接中')
  },
  get error() {
    return tr('连接异常')
  },
}
export const backendNames = {
  get personal() {
    return tr('本机 Claude Code · 个人助手')
  },
  get model() {
    return tr('对话模型')
  },
  get claude() {
    return tr('Claude Code · 独立执行端')
  },
  get faq() {
    return tr('本地知识问答')
  },
}
