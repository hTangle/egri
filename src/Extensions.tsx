import { tr } from './i18n.ts'
import { useState, useRef, useEffect } from 'react'
import type { NativeExtension, RemoteSession } from '../shared.ts'
import { errorMessage, nativeRequest } from './remote.ts'
import { useUI } from './ui.tsx'

const categories = { skill: 'Skills', mcp: 'MCP', command: 'Slash Commands' }
export function Extensions({ s, insert }: { s: RemoteSession; insert: (text: string) => void }) {
  const { open } = useUI()
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const [data, set] = useState<{ items: NativeExtension[]; notes: string[] }>()
  const [query, search] = useState('')
  const [filter, category] = useState('')
  const [busy, loading] = useState(false)
  const [error, warn] = useState('')
  const disabled = busy || !s.active || s.thinking || !!s.queuedCount || s.permission === 'read-only'
  async function select(item?: NativeExtension) {
    if (disabled) return
    loading(true)
    warn('')
    try {
      if (!item) {
        set(undefined)
        set(await nativeRequest('extensions', { id: s.id, confirm: true }))
      } else if (item.insert) {
        const text =
          s.agent === 'codex' && item.kind === 'command' && item.name.startsWith('prompts:')
            ? (
                await nativeRequest<{ text: string }>('promptTemplate', {
                  id: s.id,
                  name: item.name.slice(8),
                })
              ).text
            : item.insert
        if (!mounted.current) return
        insert(text)
        open(null)
      }
    } catch (e) {
      warn(errorMessage(e))
    } finally {
      loading(false)
    }
  }
  const items = data?.items.filter((i) =>
    [i.name, i.server, categories[i.kind]]
      .join(' ')
      .toLowerCase()
      .includes(query.trim().toLowerCase().replace(/^[$/]/, '')),
  )
  return (
    <div className="extension-list">
      <small>
        {tr('从当前项目读取')} {s.agent}{' '}
        {tr(
          '扩展，可能启动已配置的 MCP 服务。仅在信任该项目时读取。选择后插入草稿，发送后按当前权限执行。',
        )}
      </small>
      <div>
        <button className="btn" disabled={disabled} onClick={() => void select()}>
          {busy ? tr('正在读取…') : data ? tr('重新读取') : tr('读取本机扩展')}
        </button>
        {disabled && !busy && <small>{tr('请在空闲的非只读开发会话中使用。')}</small>}
        {data && (
          <input
            type="search"
            placeholder={tr('搜索技能、服务或命令')}
            aria-label={tr('搜索扩展')}
            value={query}
            onChange={(e) => search(e.target.value)}
          />
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      {data && (
        <div className="extension-filters">
          {Object.entries({ '': tr('全部'), ...categories }).map(([key, value]) => (
            <button key={key} className="btn" aria-pressed={filter === key} onClick={() => category(key)}>
              {value}
            </button>
          ))}
        </div>
      )}
      {data?.notes.map((text) => (
        <small key={text}>{tr(text)}</small>
      ))}
      {items &&
        Object.entries(categories).map(([kind, title]) => {
          if (filter && filter !== kind) return null
          const group = items.filter((i) => i.kind === kind)
          return (
            <div key={kind}>
              <strong>
                {title} · {group.length}
              </strong>
              {group.map((i) => (
                <button
                  disabled={disabled || !i.insert}
                  key={[i.server, i.name].join('/')}
                  onClick={() => void select(i)}
                >
                  <span>
                    {i.server && i.server + ' / '}
                    {kind === 'command' ? '/' : ''}
                    {i.name}
                  </span>
                  <small>{tr(i.via)}</small>
                </button>
              ))}
            </div>
          )
        })}
    </div>
  )
}

export function encodeDocument(file: File, session: string) {
  return new Promise<{ name: string; session: string; data: string }>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(Error(tr('读取附件失败')))
    reader.onload = () => resolve({ name: file.name, session, data: String(reader.result).split(',')[1] })
    reader.readAsDataURL(file)
  })
}
