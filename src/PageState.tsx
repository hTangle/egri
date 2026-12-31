import { tr } from './i18n.ts'
import { CircleAlert, Inbox, LoaderCircle, LockKeyhole, RefreshCw } from 'lucide-react'
import './page-state.css'

type Props = {
  kind?: 'loading' | 'error' | 'empty' | 'locked'
  title: string
  detail?: string
  action?: () => void
  label?: string
}
export function PageState({ kind = 'loading', title, detail, action, label = tr('重试') }: Props) {
  const Icon = { loading: LoaderCircle, error: CircleAlert, empty: Inbox, locked: LockKeyhole }[kind]
  return (
    <div className="page-state" data-state={kind} role={kind === 'error' ? 'alert' : 'status'}>
      <div>
        <Icon aria-hidden size={20} className={kind === 'loading' ? 'spin' : undefined} />
      </div>
      <strong>{title}</strong>
      {detail && <p>{detail}</p>}
      {action && (
        <button type="button" className="btn" onClick={action}>
          {kind === 'error' && <RefreshCw />}
          {label}
        </button>
      )}
    </div>
  )
}
