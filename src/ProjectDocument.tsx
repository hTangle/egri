import { tr } from './i18n.ts'
import { PageState } from './PageState.tsx'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, ChevronRight, RefreshCw, TextQuote, X } from 'lucide-react'
import { brand, projectImage, prototypeFile, type RemoteFiles } from '../shared.ts'
import { Prototype } from './Prototype.tsx'
import { PreviewImage } from './PreviewImage.tsx'
import { PreviewLinks } from './PreviewLinks.tsx'
import { Text } from './Chat.tsx'
import { fileHref, type FileLink } from './project-links.ts'
import { errorMessage } from './remote.ts'
import { projectName } from './sessions.ts'
import { useUI } from './ui.tsx'
import './document.css'

type Result =
  | { text: string; version: string }
  | { image: string; version: string }
  | { choices: string[] }
  | { error: string }
type Panel = {
  preview: (link: FileLink) => void
  back: () => void
  backLabel: string
  close: () => void
  reference?: (path: string) => void
}

export default function ProjectDocument({ link, panel }: { link: FileLink; panel?: Panel }) {
  const { id, path, anchor } = link
  const preview = panel?.preview
  const { data, remote } = useUI()
  const { api, index } = remote
  const directory = index?.sessions.find((s) => s.id === id)?.directory ?? ''
  const [result, setResult] = useState<Result>()
  const [refresh, reload] = useState(0)
  const [source, showSource] = useState(false)
  const [draft, edit] = useState<{
    text: string
    version: string
    original: string
    id: string
    path: string
  }>()
  const [saving, setSaving] = useState(false)
  const [issue, report] = useState('')
  const editing = draft?.path === path && draft.id === id ? draft : undefined
  const latest = result && 'text' in result ? result : undefined
  const conflict = !!editing && latest?.version !== editing.version
  const dirty = !!editing && editing.text !== editing.original
  const leave = () => !saving && (!dirty || window.confirm(tr('放弃未保存的编辑？')))
  useEffect(() => {
    if (!dirty) return
    const guard = (e: BeforeUnloadEvent) => e.preventDefault()
    window.addEventListener('beforeunload', guard)
    return () => window.removeEventListener('beforeunload', guard)
  }, [dirty])
  async function save() {
    if (!editing || !dirty || saving || conflict) return
    setSaving(true)
    try {
      await api.request('saveDocument', { id, path, version: editing.version, text: editing.text })
      edit(undefined)
      report('')
      reload((n) => n + 1)
    } catch (e) {
      report(errorMessage(e))
    } finally {
      setSaving(false)
    }
  }
  const [watch, setWatch] = useState('连接中…')
  const body = useRef<HTMLDivElement>(null)
  const image = result && 'image' in result ? result.image : undefined
  const prototype = prototypeFile(path)
  const markdown = /\.(md|markdown)$/i.test(path)
  const text = result && 'text' in result ? result.text : undefined

  useEffect(() => {
    if (preview) return
    const previous = document.title
    document.title = path.split('/').at(-1) + ' · ' + brand.name
    return () => {
      document.title = previous
    }
  }, [path, preview])

  useEffect(() => {
    const ctrl = new AbortController()
    const { signal } = ctrl
    let events: EventSource | undefined
    let changed = false
    let version = ''
    let reading = false
    async function load() {
      if (!data.runtime) throw Error(tr('请使用本机管理员账号打开项目文件。'))
      if (id === '-') {
        const choices = await api.request<string[]>('documentSessions', { path }, signal)
        if (signal.aborted) return
        if (!choices.length) throw Error(tr('未找到文档，请检查文件是否已移动，或项目是否仍在工作台中。'))
        if (choices.length === 1) location.replace(fileHref(choices[0], path, anchor))
        else setResult({ choices })
        return
      }
      const file = await api.request<RemoteFiles>('files', { id, path, kind: 'file', version }, signal)
      if (signal.aborted || (version && version === file.version)) return
      if (file.image && file.version) {
        version = file.version
        setResult({ image: file.image, version })
        return
      }
      if (file.text === undefined) throw Error(tr('无法读取文件。'))
      version = file.version ?? ''
      setResult({ text: file.text, version })
    }
    async function check() {
      if (document.hidden || signal.aborted) return
      if (reading) {
        changed = true
        return
      }
      reading = true
      try {
        await load()
      } catch (e) {
        version = ''
        if (!signal.aborted) setResult({ error: errorMessage(e) })
      } finally {
        reading = false
        if (changed) {
          changed = false
          void check()
        }
      }
    }
    function connect() {
      events?.close()
      if (document.hidden || signal.aborted) return
      if (!data.runtime || id === '-') return void check()
      if (typeof EventSource === 'undefined') {
        setWatch(tr('需手动刷新'))
        return void check()
      }
      setWatch(tr('连接中…'))
      const stream = new EventSource('/api/runtime/file-events?' + new URLSearchParams({ id, path }))
      events = stream
      stream.onmessage = () => {
        // The watcher is ready before the first snapshot. Read after reconnect
        // too, to catch saves while the browser was disconnected.
        setWatch(tr('实时更新'))
        void check()
      }
      stream.onerror = () => {
        setWatch(stream.readyState === EventSource.CLOSED ? tr('需手动刷新') : tr('重新连接中…'))
        if (!version) void check()
      }
    }
    connect()
    document.addEventListener('visibilitychange', connect)
    return () => {
      ctrl.abort()
      events?.close()
      document.removeEventListener('visibilitychange', connect)
    }
  }, [api, data.runtime, id, path, refresh])

  const content = useMemo(() => {
    if (text === undefined) return null
    if (text === '') return <p className="muted">{tr('空文件')}</p>
    if (!markdown || source) return <pre className="document-source">{text}</pre>
    return <Text project={{ id, directory, path, preview }}>{text}</Text>
  }, [text, markdown, source, id, directory, path, preview])

  // Navigate only on first load or an explicit link. An edit must not rewind the reader.
  const ready = text !== undefined || !!image
  useLayoutEffect(() => {
    const area = body.current
    if (!area || !ready) return
    const headings = area.querySelectorAll('h1,h2,h3,h4,h5,h6')
    const heading =
      anchor &&
      Array.from(headings).find(
        (h) => h.textContent.trim().toLowerCase().replace(/\s+/g, '-') === anchor.toLowerCase(),
      )
    if (heading) heading.scrollIntoView()
    else area.scrollTop = 0
  }, [ready, anchor])

  return (
    <div className="document-page">
      <div className="document-bar">
        {panel ? (
          <button
            className="icon"
            title={panel.backLabel}
            onClick={() => {
              if (leave()) panel.back()
            }}
          >
            <ArrowLeft size={16} />
          </button>
        ) : (
          <a
            onClick={(e) => {
              if (!leave()) e.preventDefault()
            }}
            href={id === '-' ? '/' : '/#remote/' + id}
          >
            <ArrowLeft size={16} />
            {id === '-' ? tr('工作台') : tr('返回会话')}
          </a>
        )}
        <div className="document-path" title={path}>
          {panel ? (
            <>
              <strong>{path.split('/').at(-1)}</strong>
              <small>
                {path.includes('/') ? path.slice(0, path.lastIndexOf('/')) + ' · ' : ''}
                {watch}
              </small>
            </>
          ) : (
            <>
              {directory && <span>{projectName(directory)} / </span>}
              {path}
            </>
          )}
        </div>
        {panel?.reference && ready && (
          <button className="icon" title={tr('引用路径到对话')} onClick={() => panel.reference?.(path)}>
            <TextQuote size={16} />
          </button>
        )}
        {editing ? (
          <>
            <button
              className="link"
              disabled={saving}
              onClick={() => {
                if (leave()) {
                  edit(undefined)
                  report('')
                }
              }}
            >
              {tr('取消')}
            </button>
            <button className="btn" disabled={saving || conflict || !dirty} onClick={save}>
              {saving ? tr('保存中') : tr('保存')}
            </button>
          </>
        ) : (
          data.runtime &&
          latest?.version && (
            <button
              className="btn"
              onClick={() => {
                edit({ ...latest, id, path, original: latest.text })
                report('')
              }}
            >
              {tr('编辑')}
            </button>
          )
        )}
        {!editing && (markdown || prototype) && text !== undefined && (
          <button className="btn" onClick={() => showSource(!source)}>
            {source ? tr('预览') : tr('源码')}
          </button>
        )}
        <button
          className="icon"
          aria-label={tr('重新读取')}
          title={tr('重新读取')}
          disabled={!result}
          onClick={() => reload((n) => n + 1)}
        >
          <RefreshCw size={16} />
        </button>
        {panel && (
          <button
            className="icon"
            title={tr('关闭预览')}
            onClick={() => {
              if (leave()) panel.close()
            }}
          >
            <X size={17} />
          </button>
        )}
      </div>
      {!editing && data.runtime && id !== '-' && result && (prototype || projectImage(path)) && (
        <PreviewLinks link={link} panel={!!panel} version={'version' in result ? result.version : ''} />
      )}
      {editing ? (
        <div className="document-edit">
          {conflict && (
            <div role="alert">
              {tr('文件已在外部修改或移走，已阻止覆盖。请保留草稿并核对最新内容。')}
              {latest && (
                <details>
                  <summary>{tr('查看磁盘版本')}</summary>
                  <pre>{latest.text}</pre>
                </details>
              )}
            </div>
          )}
          {issue && <p role="alert">{issue}</p>}
          <textarea
            value={editing.text}
            aria-label={tr('编辑文件')}
            spellCheck={false}
            readOnly={saving}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === 's') {
                e.preventDefault()
                void save()
              }
            }}
            onChange={(e) => edit({ ...editing, text: e.target.value })}
          />
          <small>{tr('UTF-8 · 最大 256 KiB · ⌘ / Ctrl + S 保存 · 任务执行期间禁止覆盖')}</small>
        </div>
      ) : prototype && latest && !source ? (
        <Prototype html={latest.text} version={latest.version} />
      ) : image ? (
        <PreviewImage image={image} name={path.split('/').at(-1) ?? path} />
      ) : (
        <div className="document-body" ref={body}>
          <article>
            {!result && <PageState title={tr('正在读取文件…')} />}
            {result && 'error' in result && (
              <PageState
                kind="error"
                title={tr('暂时无法打开文档')}
                detail={result.error}
                action={() => reload((n) => n + 1)}
              />
            )}
            {result && 'choices' in result && (
              <>
                <h2>{tr('请选择项目')}</h2>
                <p className="muted">{tr('多个项目中都有这份文件。')}</p>
                {result.choices.map((sid) => (
                  <a className="document-choice" key={sid} href={fileHref(sid, path, anchor)}>
                    {index?.sessions.find((s) => s.id === sid)?.directory ?? sid}
                    <ChevronRight size={16} />
                  </a>
                ))}
              </>
            )}
            {content}
          </article>
        </div>
      )}
    </div>
  )
}
