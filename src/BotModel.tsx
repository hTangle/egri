import { tr } from './i18n.ts'
import { useEffect, useRef, useState } from 'react'
import { ChevronDown, RefreshCw } from 'lucide-react'
import { canSelectBotModel, type Bot, type RemoteCatalog, type Session } from '../shared.ts'
import { ModelPicker } from './ModelPicker.tsx'
import { ModelMenu } from './ModelOptions.tsx'
import { useUI } from './ui.tsx'

type Props = {
  backend: Exclude<Bot['backend'], 'faq'>
  value?: string
  change: (id?: string) => void
  disabled?: boolean
  sessionBot?: Bot
}

function useBotCatalog(backend: Props['backend']) {
  const [catalog, setCatalog] = useState<RemoteCatalog>({ models: [] })
  const [loading, wait] = useState(true)
  const [error, report] = useState('')
  const [revision, refresh] = useState(0)
  const source = backend === 'model' ? tr('服务端模型') : tr('CLI 模型')
  useEffect(() => {
    const c = new AbortController()
    wait(true)
    report('')
    async function read() {
      const response = await fetch('/api/bot-models?backend=' + backend + (revision ? '&refresh=1' : ''), {
        signal: c.signal,
      })
      const body = await response.json()
      if (!response.ok) throw Error(body.error || tr('模型目录暂不可用'))
      if (c.signal.aborted) return
      setCatalog(body)
      if (!body.models.length) report(tr('未发现模型，可输入完整模型 ID'))
    }
    void read()
      .catch((e) => {
        if (!c.signal.aborted) report(e instanceof Error ? e.message : tr('读取模型目录失败'))
      })
      .finally(() => {
        if (!c.signal.aborted) wait(false)
      })
    return () => c.abort()
  }, [backend, revision])
  return { source, catalog, error, loading, reload: () => refresh((n) => n + 1) }
}

function followBot(bot: Bot) {
  return tr('跟随智能体默认') + (bot.model ? ' · ' + bot.model : '')
}

export function BotModel({ backend, value = '', change, disabled = false, sessionBot }: Props) {
  const { data } = useUI()
  const { source, catalog, error, loading, reload } = useBotCatalog(backend)
  const [filter, choose] = useState('')
  const prefix = (id: string) => (id.includes('/') ? id.split('/')[0] : '')
  const providers = [...new Set(catalog.models.map((m) => prefix(m.id)).filter(Boolean))]
  const provider = providers.includes(filter) ? filter : ''
  const defaultLabel = sessionBot
    ? followBot(sessionBot)
    : backend === 'model'
      ? tr('跟随服务器默认') + (data.model ? ' · ' + data.model : '')
      : tr('跟随 Claude Code 默认')
  return (
    <div className="bot-model">
      {providers.length > 0 && (
        <label>
          {tr('供应商 / 路由筛选')}
          <select disabled={disabled} value={provider} onChange={(e) => choose(e.target.value)}>
            <option value="">{tr('全部来源')}</option>
            {providers.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
          <small>{tr('按已配置的模型 ID 前缀筛选。选择完整模型后生效。')}</small>
        </label>
      )}
      <ModelPicker
        key={backend}
        label={sessionBot ? tr('会话模型') : tr('默认模型')}
        defaultLabel={defaultLabel}
        source={source}
        catalog={
          provider
            ? { ...catalog, models: catalog.models.filter((m) => prefix(m.id) === provider) }
            : catalog
        }
        selected={value}
        locked={disabled}
        allowCustom
        select={(id) => change(id || undefined)}
        action={
          <button
            type="button"
            className="link"
            disabled={disabled || loading}
            aria-label={tr('刷新模型列表')}
            onClick={reload}
          >
            <RefreshCw size={13} />
            {loading ? tr('读取中…') : tr('刷新')}
          </button>
        }
      />
      {error && <small role="status">{error}</small>}
      <small>
        {sessionBot
          ? tr('只影响这次网页会话，飞书仍使用智能体默认模型。')
          : tr('飞书和跟随默认的网页会话将从下一轮开始使用。')}
      </small>
    </div>
  )
}

function SessionMenu({ bot, backend, value, change }: Props & { bot: Bot }) {
  const { source, catalog, error, loading, reload } = useBotCatalog(backend)
  return (
    <div className="run-popup model" role="group" aria-label={tr('选择会话模型')}>
      <div className="run-popup-head">
        {tr('会话模型')}
        <span>{tr('仅当前网页会话')}</span>
      </div>
      <ModelMenu
        catalog={catalog}
        source={source}
        selected={value || ''}
        defaultLabel={followBot(bot)}
        locked={false}
        allowCustom
        select={change}
      />
      <div className="run-popup-foot">
        <small role="status">
          {error || (loading ? tr('正在读取模型…') : tr('飞书使用智能体默认模型'))}
        </small>
        <button type="button" disabled={loading} onClick={reload}>
          <RefreshCw size={13} />
          {tr('刷新')}
        </button>
      </div>
    </div>
  )
}

export function SessionBotModel({
  session,
  bot,
  disabled,
  saving,
}: {
  session: Session
  bot: Bot
  disabled: boolean
  saving: (pending: boolean) => void
}) {
  const { act, data } = useUI()
  const [open, show] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    if (disabled) return show(false)
    function outside(e: Event) {
      if (!ref.current?.contains(e.target as Node)) show(false)
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
    }
  }, [open, disabled])
  const backend = bot.backend
  if (
    data.demo ||
    bot.localTeam ||
    session.inbox ||
    session.groupRoom ||
    session.archived ||
    session.links.some((l) => l.group) ||
    !canSelectBotModel(data.me, backend)
  )
    return null
  const value = session.botModel?.id
  const current = value || bot.model || tr('智能体默认')
  return (
    <div
      ref={ref}
      className="run-controls"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && open) {
          show(false)
          ref.current?.querySelector('button')?.focus()
        }
      }}
    >
      <button
        className="run-model"
        type="button"
        disabled={disabled}
        aria-expanded={open}
        aria-label={tr('选择会话模型，当前 ') + current}
        title={value || followBot(bot)}
        onClick={() => show(!open)}
      >
        <span>{current}</span>
        <ChevronDown size={13} />
      </button>
      {open && !disabled && (
        <SessionMenu
          key={backend}
          backend={backend}
          bot={bot}
          value={value}
          change={async (id) => {
            show(false)
            if ((id || '') === (value || '')) return
            saving(true)
            try {
              await act('update', { id: session.id, botModel: { backend, id } })
            } finally {
              saving(false)
            }
          }}
        />
      )}
    </div>
  )
}
