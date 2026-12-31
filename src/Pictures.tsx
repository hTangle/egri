import { tr } from './i18n.ts'
import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import type { ClipboardEvent, DragEvent, RefObject } from 'react'
import { Paperclip, X } from 'lucide-react'
import { pictureBytes, pictureLimitMessage } from '../shared.ts'
import { useUI } from './ui.tsx'
import './pictures.css'

const ImagePreview = lazy(() => import('./ImagePreview.tsx'))

type Gallery = { index: number; slides: { src: string; alt: string }[] }
type Removal = { remove: (index: number) => void; disabled: boolean }

function Thumbnail({ url, index, open }: { url: string; index: number; open: () => void }) {
  const [failed, fail] = useState(false)
  if (failed) return <small>{tr('图片不可用')}</small>
  return (
    <button
      type="button"
      className="picture-thumbnail"
      title={tr('查看大图')}
      aria-haspopup="dialog"
      onClick={open}
    >
      <img loading="lazy" src={url} alt={tr('图片 ') + (index + 1)} onError={() => fail(true)} />
    </button>
  )
}

function PictureStrip({ urls, removal }: { urls: string[]; removal?: Removal }) {
  const [gallery, show] = useState<Gallery>()
  function open(index: number) {
    // Keep the active slide and zoom stable when the session refreshes.
    show({ index, slides: urls.map((src, i) => ({ src, alt: tr('图片 ') + (i + 1) })) })
  }
  return (
    <div className="picture-strip">
      {urls.map((url, i) => (
        <div className="picture-slot" key={url}>
          <Thumbnail url={url} index={i} open={() => open(i)} />
          {removal && (
            <button
              type="button"
              className="picture-remove"
              aria-label={tr('移除图片 ') + (i + 1)}
              disabled={removal.disabled}
              onClick={() => removal.remove(i)}
            >
              <X size={14} />
            </button>
          )}
        </div>
      ))}
      {gallery && (
        <Suspense fallback={null}>
          <ImagePreview {...gallery} close={() => show(undefined)} />
        </Suspense>
      )}
    </div>
  )
}

export function Pictures({ session, ids }: { session: string; ids: string[] }) {
  return (
    <PictureStrip
      urls={ids.map((id) => '/api/images/' + encodeURIComponent(session) + '/' + encodeURIComponent(id))}
    />
  )
}

function DraftPictures({ files, ...removal }: { files: File[] } & Removal) {
  const [urls, setUrls] = useState<string[]>([])
  useEffect(() => {
    const next = files.map((file) => URL.createObjectURL(file))
    setUrls(next)
    return () => next.forEach((url) => URL.revokeObjectURL(url))
  }, [files])
  return <PictureStrip urls={urls} removal={removal} />
}

function read(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1])
    reader.onerror = () => reject(Error(tr('图片读取失败')))
    reader.readAsDataURL(file)
  })
}

export function useAttachments(
  session: string,
  enabled: boolean,
  area: RefObject<HTMLTextAreaElement | null>,
  write: (fn: (text: string) => string) => void,
  locked: boolean,
) {
  const {
    pictureDrafts,
    notify,
    data: { pictureLimit },
  } = useUI()
  const [progress, setProgress] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  const [files, show] = useState(() => pictureDrafts.get(session) ?? [])
  const [sending, setSending] = useState(false)
  const active = useRef(false)
  const uploading = useRef<AbortController | null>(null)
  useEffect(() => () => uploading.current?.abort(), [])
  const disabled = locked || sending
  function save(next: File[]) {
    if (next.length) pictureDrafts.set(session, next)
    else pictureDrafts.delete(session)
    show(next)
  }
  async function add(items: File[]) {
    if (disabled) return
    const images: File[] = []
    const text: string[] = []
    try {
      for (const file of items) {
        if (file.type.startsWith('image/') || /\.(png|jpg|jpeg|gif|webp)$/i.test(file.name)) {
          if (!enabled) return notify(tr('当前会话仅支持文本文件'))
          if (file.size > pictureBytes || !file.size) return notify(tr('请选择 10 MB 以内的非空图片'))
          if (file.type && !/^image\/(jpeg|png|gif|webp)$/.test(file.type))
            return notify(tr('支持 PNG、JPEG、WebP 和 GIF 图片'))
          images.push(file)
        } else {
          if (file.size > 30000) return notify(tr('仅支持 30 KB 以内的文本文件'))
          const body = await file.text()
          if (body.includes('\u0000')) return notify(tr('不支持此文件格式'))
          text.push('\n' + file.name + '\n\x60\x60\x60\n' + body + '\n\x60\x60\x60\n')
        }
      }
      const next = [...(pictureDrafts.get(session) ?? []), ...images]
      if (next.length > pictureLimit) return notify(pictureLimitMessage(pictureLimit))
      if (images.length) save(next)
      if (text.length) write((v) => v + text.join(''))
      area.current?.focus()
    } catch {
      notify(tr('文件读取失败，请重新添加'))
    }
  }
  const events = {
    onPaste(e: ClipboardEvent) {
      const files = Array.from(e.clipboardData.files)
      if (!files.length) return
      e.preventDefault()
      void add(files)
    },
    onDragOver(e: DragEvent) {
      if (e.dataTransfer.types.includes('Files')) e.preventDefault()
    },
    onDrop(e: DragEvent) {
      if (!e.dataTransfer.files.length) return
      e.preventDefault()
      void add(Array.from(e.dataTransfer.files))
    },
  }
  async function submit(send: (ids?: string[]) => Promise<unknown>) {
    if (disabled || active.current) return false
    if (files.length > pictureLimit) {
      notify(pictureLimitMessage(pictureLimit))
      return false
    }
    setProgress(0)
    active.current = true
    setSending(true)
    const controller = new AbortController()
    uploading.current = controller
    try {
      const ids: string[] = []
      for (const file of files) {
        const data = await read(file)
        const res = await fetch('/api/images/' + encodeURIComponent(session), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ data }),
          signal: controller.signal,
        })
        const result = await res.json()
        if (!res.ok || !result.id) throw Error(result.error || tr('上传图片失败'))
        ids.push(result.id)
        setProgress(ids.length)
      }
      if (await send(ids.length ? ids : undefined)) {
        if (pictureDrafts.get(session) === files) save([])
        return true
      }
    } catch (err) {
      if (!controller.signal.aborted) notify(err instanceof Error ? err.message : tr('图片发送失败'))
    } finally {
      active.current = false
      uploading.current = null
      setSending(false)
    }
    return false
  }
  const label = enabled ? tr('添加图片或文本文件') : tr('附加文本文件')
  const picker = (
    <>
      <input
        type="file"
        aria-label={tr('选择消息附件')}
        hidden
        multiple
        ref={input}
        onChange={(e) => {
          const selected = Array.from(e.target.files ?? [])
          e.target.value = ''
          void add(selected)
        }}
      />
      <button
        className="icon attach"
        disabled={disabled}
        type="button"
        title={label}
        aria-label={label}
        onClick={() => input.current?.click()}
      >
        <Paperclip size={18} />
      </button>
    </>
  )
  const preview = files.length > 0 && (
    <div className="picture-draft">
      <DraftPictures
        files={files}
        disabled={disabled}
        remove={(i) => save(files.filter((_, n) => n !== i))}
      />
      <small role="status">
        {sending
          ? tr('正在上传图片 ') + progress + ' / ' + files.length
          : files.length > pictureLimit
            ? pictureLimitMessage(pictureLimit) + tr('，请移除多余图片')
            : files.length + ' / ' + pictureLimit + tr(' 张 · 图片随消息交给模型，工作台保留 30 天')}
      </small>
    </div>
  )
  return { events, picker, preview, submit, sending, files, has: files.length > 0 }
}
