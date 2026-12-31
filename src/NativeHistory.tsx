import { dateLocale, tr } from './i18n.ts'
import { useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import type { NativeEntry, RemoteAgent } from '../shared.ts'
import { remoteAgents } from '../shared.ts'
import { errorMessage } from './remote.ts'
import { useUI } from './ui.tsx'

export default function NativeHistory({
  id,
  directory,
  agent,
  busy,
  onImport,
}: {
  id: string
  directory: string
  agent: RemoteAgent
  busy: boolean
  onImport: (entry: NativeEntry) => void
}) {
  const {
    selectRemote,
    data,
    remote: { api },
  } = useUI()
  const [items, setItems] = useState<NativeEntry[]>()
  const [error, setError] = useState('')
  const [version, refresh] = useState(0)
  const [search, setSearch] = useState('')
  useEffect(() => {
    const ctrl = new AbortController()
    setItems(undefined)
    setError('')
    api
      .request<NativeEntry[]>('nativeHistory', { id, directory, agent }, ctrl.signal)
      .then((rows) => {
        if (!ctrl.signal.aborted) setItems(rows)
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) setError(errorMessage(e))
      })
    return () => ctrl.abort()
  }, [id, directory, agent, version, api])
  const matches = items?.filter((r) =>
    [r.title, r.preview, r.id].some((s) => s.toLowerCase().includes(search.trim().toLowerCase())),
  )
  return (
    <section className="stack" aria-label={tr('原生会话历史')}>
      <div className="between">
        <strong>
          {remoteAgents[agent]} {tr('· 原生历史')}
        </strong>
        <button
          type="button"
          className="link"
          disabled={busy || (!items && !error)}
          onClick={() => refresh((v) => v + 1)}
        >
          <RefreshCw size={14} />
          {tr('刷新历史')}
        </button>
      </div>
      <small>
        {data.runtime
          ? tr('只导入当前项目的对话正文。请先在原生 CLI 停止输入，导入后点击「恢复会话」继续。')
          : tr('只显示当前目录的会话。导入后可先查看记录，点击「恢复会话」继续对话。')}
      </small>
      {error ? (
        <div className="error" role="alert">
          {error}
        </div>
      ) : !items ? (
        <small role="status">{tr('正在读取设备上的历史…')}</small>
      ) : !items.length ? (
        <small role="status">
          {data.runtime
            ? tr('未找到该项目的原生会话。请核对所选目录、Agent 和当前 CLI 账号。')
            : tr('当前目录没有可导入的原生会话。已归档的记录可在会话列表的「归档」中查找。')}
        </small>
      ) : (
        <>
          <input
            type="search"
            aria-label={tr('搜索原生会话')}
            placeholder={data.runtime ? tr('搜索标题、摘要或原生 ID') : tr('搜索标题、最近消息或会话 ID')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {data.runtime && (
            <small role="status">
              {tr('匹配')} {matches?.length} / {items.length} {tr('个会话 · 仅检索已载入的历史')}
            </small>
          )}
          {!matches?.length && <small role="status">{tr('没有匹配的记录。')}</small>}
          <div className="native-list">
            {matches?.map((r) => (
              <article key={r.id}>
                <strong>{r.title}</strong>
                <small title={r.id}>
                  {new Date(r.modified).toLocaleString(dateLocale())} · {r.id.slice(-8)}
                  {r.count != null && ' · ' + r.count + tr(' 条消息')}
                  {r.existing &&
                    (r.existing.active
                      ? tr(' · 运行中')
                      : data.runtime
                        ? tr(' · 已在工作台')
                        : tr(' · 已导入'))}
                </small>
                {r.preview && r.preview !== r.title && <p>{r.preview}</p>}
                <div>
                  {r.existing && (
                    <button
                      type="button"
                      className="btn"
                      disabled={busy}
                      onClick={() => selectRemote(r.existing!.id)}
                    >
                      {tr('打开已有会话')}
                    </button>
                  )}
                  {!r.existing?.active && (
                    <button
                      type="button"
                      className="btn primary"
                      disabled={busy}
                      onClick={() => onImport(r)}
                    >
                      {busy ? tr('正在导入…') : r.existing ? tr('同步并打开') : tr('导入并打开')}
                    </button>
                  )}
                </div>
              </article>
            ))}
          </div>
        </>
      )}
    </section>
  )
}
