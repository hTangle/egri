import { dateLocale, tr } from './i18n.ts'
import { useEffect, useState } from 'react'
import { Clock3, Copy, ExternalLink, Link2, LockKeyhole, Share2 } from 'lucide-react'
import { fileHref, type FileLink } from './project-links.ts'
import { copyText } from './clipboard.ts'
import { Dialog } from './ui.tsx'
import { previewShareRequest, errorMessage } from './remote.ts'

type Entry = { id: string; created: number; expires: number }
type Shares = { links: Entry[]; created?: { id: string; token: string; expires: number } }
const when = (ms: number) => new Date(ms).toLocaleString(dateLocale(), { hour12: false })

function ShareDialog({ id, path, version, close }: FileLink & { version: string; close: () => void }) {
  const [copyState, setCopyState] = useState('')
  const [ttl, change] = useState(3600)
  const [shares, set] = useState<Shares>()
  const [busy, wait] = useState(false)
  const [error, report] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    previewShareRequest<Shares>('list', { id, path }, controller.signal)
      .then(set)
      .catch((e) => {
        if (!controller.signal.aborted) report(errorMessage(e))
      })
    return () => controller.abort()
  }, [id, path])
  async function update(share?: string) {
    setCopyState('')
    wait(true)
    report('')
    try {
      const next = share
        ? await previewShareRequest<Shares>('revoke', { id, path, share })
        : await previewShareRequest<Shares>('create', { id, path, version, ttl })
      set({
        ...next,
        created:
          next.created ??
          (next.links.some((l) => l.id === shares?.created?.id) ? shares?.created : undefined),
      })
    } catch (e) {
      report(errorMessage(e))
    } finally {
      wait(false)
    }
  }
  const issued = shares?.created
  const url = issued ? location.origin + '/?preview=shared#' + issued.token : ''
  return (
    <Dialog title={tr('限时分享')} onDismiss={close}>
      <div className="body stack preview-sharing">
        <div className="group">
          <strong>{path.split('/').at(-1)}</strong>
          <p>
            {tr(
              '持链接者可查看和保存当前文件的完整副本，包括内嵌数据。后续修改不会同步，其他文件和会话不会共享。',
            )}
          </p>
          {location.protocol === 'http:' && (
            <small>{tr('当前连接使用 HTTP，请只在可信网络内分享。')}</small>
          )}
        </div>
        {!version ? (
          <p>{tr('原文件暂时不可用，仍可撤销之前创建的链接。')}</p>
        ) : issued ? (
          <div className="stack">
            <div className="between">
              <strong>{tr('链接已生成')}</strong>
              <small>
                {when(issued.expires)} {tr('到期')}
              </small>
            </div>
            <div className="share-row">
              <input
                readOnly
                value={url}
                aria-label={tr('限时分享链接')}
                onFocus={(e) => e.currentTarget.select()}
              />
              <button
                className="btn"
                onClick={async () => {
                  try {
                    await copyText(url)
                    setCopyState(tr('已复制链接'))
                  } catch {
                    setCopyState(tr('复制失败，请手动选择链接复制'))
                  }
                }}
              >
                <Copy />
                {tr('复制链接')}
              </button>
            </div>
            <small role="status">{copyState || tr('链接仅在本次显示，关闭前请先复制。')}</small>
          </div>
        ) : (
          <div className="share-row">
            <Clock3 size={16} />
            <span>{tr('有效期')}</span>
            <select
              aria-label={tr('分享有效期')}
              value={ttl}
              onChange={(e) => change(Number(e.target.value))}
              disabled={busy}
            >
              <option value={3600}>{tr('1 小时')}</option>
              <option value={86400}>{tr('24 小时')}</option>
              <option value={604800}>{tr('7 天')}</option>
            </select>
            <button className="btn primary" disabled={busy || !shares || !version} onClick={() => update()}>
              <Link2 />
              {tr('生成链接')}
            </button>
          </div>
        )}
        {error && <p role="alert">{error}</p>}
        {!shares && !error && <small role="status">{tr('正在检查分享链接…')}</small>}
        {shares && shares.links.length > 0 && (
          <div className="share-active">
            <h4>
              {tr('有效链接 ·')} {shares.links.length}
            </h4>
            {shares.links.map((l) => (
              <div key={l.id} className="between">
                <div>
                  {when(l.expires)} {tr('到期')}
                  <small>
                    {when(l.created)} {tr('创建')}
                    {issued?.id === l.id ? tr(' · 本次生成') : ''}
                  </small>
                </div>
                <button className="link" disabled={busy} onClick={() => update(l.id)}>
                  {tr('撤销')}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </Dialog>
  )
}

export function PreviewLinks({
  link,
  panel,
  version,
}: {
  link: FileLink
  panel: boolean
  version: string
}) {
  const [sharing, open] = useState<string>()
  return (
    <div className="preview-links">
      <small>
        <LockKeyhole size={13} /> {tr('登录后可见')}
      </small>
      {panel && version && (
        <a
          className="link"
          target="_blank"
          rel="noopener noreferrer"
          href={fileHref(link.id, link.path, link.anchor)}
        >
          <ExternalLink size={15} />
          {tr('在浏览器打开')}
        </a>
      )}
      <button className="link" onClick={() => open(version)}>
        <Share2 size={15} />
        {version ? tr('限时分享') : tr('管理分享')}
      </button>
      {sharing !== undefined && <ShareDialog {...link} version={sharing} close={() => open(undefined)} />}
    </div>
  )
}
