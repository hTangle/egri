import { useState, useEffect } from 'react'
import { Globe, RefreshCw } from 'lucide-react'
import {
  networkDefaults,
  type Bot,
  type McpGrant,
  type NetworkScope,
  type NetworkGrant,
  assistantTools,
} from '../shared.ts'
import { tr } from './i18n.ts'
import { Toggle } from './ui.tsx'

type Endpoint = Omit<McpGrant, 'tools'> & { tools?: string[] }
const scopes = [
  ['owner', '本人私聊'],
  ['group', '群聊提问'],
  ['scheduled', '定时执行'],
] as const

export function AssistantNetworkPanel({ bot, change }: { bot: Bot; change: (next: Bot) => void }) {
  const [scope, choose] = useState<NetworkScope>('owner')
  const [list, show] = useState<Endpoint[]>([])
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [refresh, reload] = useState(0)
  useEffect(() => {
    const c = new AbortController()
    setError('')
    setBusy('list')
    fetch('/api/assistant-mcp', { signal: c.signal })
      .then((r) => {
        if (!r.ok) throw Error()
        return r.json()
      })
      .then(show)
      .catch(() => {
        if (!c.signal.aborted) setError(tr('未能读取本机 MCP 配置'))
      })
      .finally(() => {
        if (!c.signal.aborted) setBusy('')
      })
    return () => c.abort()
  }, [refresh])
  const config = bot.assistantNetwork ?? networkDefaults()
  const selected = config[scope]
  const set = (changes: Partial<NetworkGrant>) =>
    change({ ...bot, assistantNetwork: { ...config, [scope]: { ...selected, ...changes } } })
  const locked = scope === 'owner' && bot.privateTools === false
  const tools = (source: Endpoint, names: string[]) => {
    const servers = selected.servers.filter((s) => s.id !== source.id)
    if (names.length) servers.push({ ...source, tools: names })
    set({ servers })
  }
  async function inspect({ id, revision }: Endpoint) {
    setBusy(id)
    setError('')
    try {
      const res = await fetch('/api/assistant-mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, revision }),
      })
      if (!res.ok) throw Error()
      const result = await res.json()
      show((current) => current.map((s) => (s.id === id ? result : s)))
    } catch {
      setError(tr('无法读取 MCP 工具，请检查服务配置和登录状态'))
    } finally {
      setBusy('')
    }
  }
  const rows = [...list, ...selected.servers.filter((s) => !list.some((x) => x.id === s.id))]
  return (
    <section className="assistant-network">
      <div className="between">
        <h4>
          <Globe />
          {tr('联网与 MCP')}
        </h4>
        <button type="button" className="link" disabled={!!busy} onClick={() => reload((v) => v + 1)}>
          <RefreshCw size={14} />
          {tr('重新检测')}
        </button>
      </div>
      <div className="network-scenes">
        {scopes.map(([value, title]) => (
          <button key={value} type="button" aria-pressed={scope === value} onClick={() => choose(value)}>
            {tr(title)}
          </button>
        ))}
      </div>
      <small>
        {locked
          ? tr('请先开启私人工具。')
          : scope === 'owner'
            ? tr('仅用于本人的网页对话和飞书私聊。')
            : scope === 'group'
              ? tr('适用于已开放的群聊提问，不授予主动参与。')
              : tr('仅用于个人助手执行定时任务，不影响开发会话。')}
      </small>
      <fieldset disabled={locked}>
        {(
          [
            ['search', '网页搜索', 'WebSearch'],
            ['fetch', '网页阅读', 'WebFetch'],
          ] as const
        ).map(([key, title, name]) => (
          <div className="capability-tool" key={key}>
            <div>
              <strong>{tr(title)}</strong>
              <small>{name}</small>
            </div>
            <Toggle on={selected[key]} label={tr(title)} change={(v) => set({ [key]: v })} />
          </div>
        ))}
        {scope === 'owner' && (
          <div className="capability-tool">
            <div>
              <strong>{tr('允许只读 Bash 联网')}</strong>
            </div>
            <fieldset disabled={!assistantTools(bot).bash}>
              <Toggle
                on={config.bash && assistantTools(bot).bash}
                label={tr('允许只读 Bash 联网')}
                change={(bash) => change({ ...bot, assistantNetwork: { ...config, bash } })}
              />
            </fieldset>
            <small>{tr('可访问本机和内网，命令可能外发项目资料。仅在信任当前输入时开启。')}</small>
          </div>
        )}
        <small>
          {tr(
            '网页工具受模型和 CLI 支持情况限制。读取 MCP 工具会启动对应服务。只授权可信工具，调用可能外发数据或产生写入。保存后生效。',
          )}
        </small>
        {!rows.length && !busy && !error && <p>{tr('未发现本机 MCP 服务')}</p>}
        {rows.map((s) => {
          const live = list.find((item) => item.id === s.id)
          const grant = selected.servers.find((item) => item.id === s.id)
          const stale = !!grant && grant.revision !== live?.revision
          const granted = stale ? [] : (grant?.tools ?? [])
          return (
            <div key={s.id} className="network-service">
              <div className="between">
                <strong>{s.id}</strong>
                {live && (
                  <button type="button" className="link" disabled={!!busy} onClick={() => inspect(s)}>
                    {busy === s.id ? tr('读取中…') : tr('读取工具')}
                  </button>
                )}
                {grant && (
                  <button type="button" className="link" onClick={() => tools(s, [])}>
                    {tr('全部撤销')}
                  </button>
                )}
              </div>
              {stale && <small>{tr('服务配置已变化，旧授权已失效。')}</small>}
              {live?.tools ? (
                <div className="network-list">
                  {live.tools.length === 0 && tr('没有可用工具')}
                  {live.tools.map((name) => (
                    <label key={name} className="check">
                      <input
                        type="checkbox"
                        checked={granted.includes(name)}
                        onChange={(e) =>
                          tools(
                            s,
                            e.target.checked ? [...granted, name] : granted.filter((n) => n !== name),
                          )
                        }
                      />
                      {name}
                    </label>
                  ))}
                </div>
              ) : (
                <small>{granted.join(' · ') || tr('未授权')}</small>
              )}
            </div>
          )
        })}
      </fieldset>
      {error && <p role="alert">{error}</p>}
    </section>
  )
}
