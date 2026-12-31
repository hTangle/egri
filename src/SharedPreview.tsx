import { dateLocale, tr, useLanguage } from './i18n.ts'
import { brand } from '../shared.ts'
import { useEffect, useState } from 'react'
import { Clock3 } from 'lucide-react'
import { PageState } from './PageState.tsx'
import { PreviewImage } from './PreviewImage.tsx'
import { Prototype } from './Prototype.tsx'
import './document.css'

type Snapshot = { name: string; expires: number; remaining: number } & (
  { html: string } | { image: string }
)

export default function SharedPreview() {
  useLanguage()
  const [file, show] = useState<Snapshot>()
  const [error, report] = useState('')
  const [retry, reload] = useState(0)
  useEffect(() => {
    let controller: AbortController
    let timer: number
    function clear() {
      window.clearTimeout(timer)
      controller?.abort()
      show(undefined)
    }
    function invalid() {
      clear()
      report(tr('链接已过期、已撤销或不存在'))
    }
    async function open() {
      clear()
      report('')
      const token = location.hash.slice(1)
      if (!/^[\w-]{43}$/.test(token)) return invalid()
      controller = new AbortController()
      const { signal } = controller
      const start = performance.now()
      try {
        const response = await fetch('/api/preview-share', {
          method: 'POST',
          credentials: 'omit',
          cache: 'no-store',
          redirect: 'error',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token }),
          signal,
        })
        if (signal.aborted) return
        if (response.status === 404 || response.status === 400) return invalid()
        if (!response.ok) throw Error()
        const snapshot: Snapshot = await response.json()
        if (signal.aborted) return
        const time = snapshot.remaining - (performance.now() - start)
        if (!(time > 0)) return invalid()
        timer = window.setTimeout(invalid, time)
        show(snapshot)
      } catch {
        if (!signal.aborted) report(tr('连接失败，请稍后重试'))
      }
    }
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) void open()
    }
    void open()
    window.addEventListener('hashchange', open)
    window.addEventListener('pagehide', clear)
    window.addEventListener('pageshow', restore)
    return () => {
      clear()
      window.removeEventListener('hashchange', open)
      window.removeEventListener('pagehide', clear)
      window.removeEventListener('pageshow', restore)
    }
  }, [retry])
  if (!file)
    return (
      <main className="empty">
        {error ? (
          <PageState
            kind="locked"
            title={tr('无法打开分享')}
            detail={error}
            action={() => reload((n) => n + 1)}
          />
        ) : (
          <PageState title={tr('正在验证分享链接…')} />
        )}
      </main>
    )
  return (
    <main className="document-page">
      <header className="document-bar shared-header">
        <img src={brand.icon} width="24" alt={brand.name} title={brand.name} />
        <strong className="document-path" title={file.name}>
          {file.name}
        </strong>
        <small>
          <Clock3 size={13} /> {new Date(file.expires).toLocaleString(dateLocale(), { hour12: false })}{' '}
          {tr('到期')}
        </small>
      </header>
      {'image' in file ? (
        <PreviewImage image={file.image} name={file.name} />
      ) : (
        <Prototype html={file.html} version={String(file.expires)} />
      )}
    </main>
  )
}
