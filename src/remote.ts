import { tr } from './i18n.ts'
import { useEffect, useRef, useState } from 'react'
import { fallback } from '../shared.ts'
import type {
  MessagePage,
  RemoteMessage,
  RemoteIndex,
  RemoteCatalog,
  RemoteSession,
  RemoteDetail,
} from '../shared.ts'
import { mergeMessages, prepend, reconcile } from './remote-messages.ts'
import { putMessage } from '../transcript.ts'
import type { View } from './remote-messages.ts'

function client(path: string) {
  async function request<T>(op: string, fields: object = {}, signal?: AbortSignal): Promise<T> {
    const files = path === '/api/runtime' && op === 'send' && 'documents' in fields && !!fields.documents
    const r = await fetch(files ? path + '/files' : path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ op, ...fields }),
      signal,
    })
    const data = await r.json()
    if (!r.ok)
      throw Error(typeof data.error === 'string' && data.error ? tr(data.error) : tr('执行端不可用'))
    return data
  }
  return { request, events: path + '/events?id=' }
}
const bridge = client('/api/bridge')
const native = client('/api/runtime')
export const previewShareRequest = client('/api/runtime/preview-shares').request
export const nativeRequest = native.request
export const remoteRequest = bridge.request
export function errorMessage(e: unknown) {
  return e instanceof Error ? e.message : tr('连接中断')
}

// Keep the remote index independent of the local SQLite revision. Do not mix accounts when re-logging.
export function useRemoteIndex(owner: string | undefined, runtime?: boolean) {
  const api = runtime ? native : bridge
  const [result, set] = useState<{ owner: string; index?: RemoteIndex; error?: string }>()
  const [version, reload] = useState(0)
  useEffect(() => {
    if (!owner) {
      set(undefined)
      return
    }
    const ctrl = new AbortController()
    let timer: number
    const resume = () => {
      if (!document.hidden && navigator.onLine) reload((v) => v + 1)
    }
    window.addEventListener('online', resume)
    window.addEventListener('pageshow', resume)
    document.addEventListener('visibilitychange', resume)
    async function poll(uid: string) {
      try {
        if (navigator.onLine && !document.hidden) {
          const index = await api.request<RemoteIndex>('index', {}, ctrl.signal)
          if (!ctrl.signal.aborted) set({ owner: uid, index })
        }
      } catch (e) {
        if (!ctrl.signal.aborted)
          set((v) => ({
            owner: uid,
            index: v?.owner === uid && v.index ? { ...v.index, peers: undefined } : undefined,
            error: errorMessage(e),
          }))
      }
      if (!ctrl.signal.aborted) timer = window.setTimeout(() => poll(uid), 5000)
    }
    void poll(owner)
    return () => {
      window.removeEventListener('online', resume)
      window.removeEventListener('pageshow', resume)
      document.removeEventListener('visibilitychange', resume)
      ctrl.abort()
      clearTimeout(timer)
    }
  }, [owner, version, api])
  const state = owner && result?.owner === owner ? result : undefined
  return { api, index: state?.index, error: state?.error, refresh: () => reload((v) => v + 1) }
}

export function useSessionCatalog(
  s: RemoteSession,
  enabled: boolean,
  api: typeof bridge,
  withEfforts = false,
) {
  const [result, set] = useState<{
    id: string
    model: string
    probe: boolean
    catalog: RemoteCatalog
    error?: string
  }>()
  const active = enabled && s.active
  const probe = api === native && s.agent === 'claude' && !!s.model && withEfforts
  useEffect(() => {
    if (!active) return
    const ctrl = new AbortController()
    const key = { id: s.id, model: s.model, probe }
    api
      .request<RemoteCatalog>('models', { id: s.id, withEfforts: probe || undefined }, ctrl.signal)
      .then((catalog) => {
        if (!ctrl.signal.aborted) set({ ...key, catalog })
      })
      .catch(() => {
        if (!ctrl.signal.aborted)
          set({ ...key, catalog: { models: [] }, error: tr('无法读取设备模型，可输入模型 ID') })
      })
    return () => ctrl.abort()
  }, [active, s.id, s.model, api, probe])
  const current =
    result?.id === s.id && result.model === s.model && (!probe || result.probe) ? result : undefined
  if (api === bridge && current && !current.catalog.models.length && s.agent === 'claude')
    return {
      catalog: { models: fallback.claude.map(({ id }) => ({ id, efforts: [] })) },
      status: tr('未获取设备目录，下列为 Claude 常用别名，实际可用性取决于账号。'),
    }
  return {
    catalog: current?.catalog ?? { models: [] },
    status:
      current?.error ??
      (active && !current
        ? tr('正在读取设备模型…')
        : current && !current.catalog.models.length
          ? tr('未获取模型，可使用默认配置或自定义模型 ID')
          : ''),
  }
}

// Refetch the authorized snapshot on every reconnect. Bursts share a single in-flight request.
export function useRemoteDetail(id: string, demo: boolean, version: number, api: typeof bridge) {
  const timeline = api === native ? true : undefined
  const [detail, setDetail] = useState<View>()
  const [error, fail] = useState('')
  const [loading, setLoading] = useState<'page' | 'all'>()
  const [read, setRead] = useState(0)
  const [network, connectionState] = useState<'offline' | 'checking' | 'ready'>(
    navigator.onLine ? 'ready' : 'offline',
  )
  const [polling, setPolling] = useState(false)
  const invalidate = useRef<() => void>(() => {})
  const pageRequest = useRef<AbortController | undefined>(undefined)
  async function older(all = false, restore?: { anchor: string; count: number }) {
    if (!detail?.before || pageRequest.current) return
    const ctrl = new AbortController()
    pageRequest.current = ctrl
    setLoading(all ? 'all' : 'page')
    setRead(0)
    const pages: RemoteMessage[][] = []
    let remaining = restore?.count ?? 0
    let cursor: MessagePage['before'] = detail.before
    try {
      do {
        const page: MessagePage = await api.request<MessagePage>(
          'older',
          { id, before: cursor, timeline },
          ctrl.signal,
        )
        if (ctrl.signal.aborted) break
        if (page.epoch !== detail.epoch || (timeline && page.before && page.before.seq >= cursor.seq))
          throw Error(tr('会话记录已变化，请重新加载'))
        pages.push(page.messages)
        cursor = page.before
        if (all) setRead((n) => n + page.messages.length)
        if (restore) {
          remaining -= page.messages.length
          if (!page.messages.length || remaining <= 0 || page.messages.some((m) => m.id === restore.anchor))
            break
        }
      } while (all && timeline && cursor)
    } catch (e) {
      if (!ctrl.signal.aborted) {
        invalidate.current()
        throw e
      }
    } finally {
      if (pageRequest.current === ctrl) {
        // Commit the contiguous prefix once, including any complete pages
        // received before a pause. Keep live messages that arrived meanwhile.
        if (pages.length) {
          const page = { messages: pages.reverse().flat(), before: cursor, epoch: detail.epoch }
          setDetail((prev) =>
            prev?.session.id === id &&
            prev.before?.seq === detail.before?.seq &&
            prev.before?.at === detail.before?.at
              ? prepend(prev, page)
              : prev,
          )
        }
        pageRequest.current = undefined
        setLoading(undefined)
      }
    }
  }
  useEffect(() => {
    const ctrl = new AbortController()
    let timer: number
    let source: EventSource | undefined
    let retry: number | undefined
    let snapshot: AbortController | undefined
    let reading = false
    let queued = false
    let revision = 0
    const pending = new Map<string, RemoteMessage>()
    function refresh() {
      if (!navigator.onLine || document.hidden || ctrl.signal.aborted || queued) return
      queued = true
      if (!reading) {
        clearTimeout(timer)
        timer = window.setTimeout(poll, 160)
      }
    }
    async function poll() {
      if (ctrl.signal.aborted || !navigator.onLine || document.hidden) return
      reading = true
      queued = false
      const start = revision
      pending.clear()
      try {
        if (!document.hidden) {
          snapshot = new AbortController()
          const current = await api.request<RemoteDetail>('detail', { id, timeline }, snapshot.signal)
          if (ctrl.signal.aborted || start !== revision) return
          const received = [...pending.values()]
          setDetail((prev) => reconcile(prev, current, received, timeline))
          fail('')
          connectionState('ready')
        }
      } catch (e) {
        if (!ctrl.signal.aborted && start === revision) {
          connectionState(navigator.onLine ? 'checking' : 'offline')
          fail(errorMessage(e))
        }
      } finally {
        reading = false
        snapshot = undefined
        if (!ctrl.signal.aborted && navigator.onLine && !document.hidden)
          timer = window.setTimeout(poll, queued ? 160 : source?.readyState === 1 ? 12000 : 2100)
      }
    }
    function visibility() {
      clearTimeout(retry)
      clearTimeout(timer)
      revision++
      queued = false
      snapshot?.abort()
      source?.close()
      source = undefined
      connectionState(navigator.onLine ? 'checking' : 'offline')
      if (document.hidden || !navigator.onLine) return
      if (!demo && typeof EventSource !== 'undefined') {
        source = new EventSource(api.events + encodeURIComponent(id))
        const connection = source
        source.onopen = () => {
          if (connection !== source) return
          setPolling(false)
          refresh()
        }
        source.onerror = () => {
          if (ctrl.signal.aborted || connection !== source) return
          setPolling(true)
          refresh()
          // A closed EventSource (e.g. a proxy returning 502) won't retry by itself.
          if (connection.readyState === EventSource.CLOSED) retry = window.setTimeout(visibility, 12000)
        }
        source.onmessage = (event) => {
          if (ctrl.signal.aborted || connection !== source) return
          if (event.data === 'reset') {
            revision++
            pageRequest.current?.abort()
            pageRequest.current = undefined
            setLoading(undefined)
            setDetail(undefined)
            return refresh()
          }
          if (event.data === 'refresh') return refresh()
          try {
            const { message } = JSON.parse(event.data) as { message: RemoteMessage }
            if (!message?.id) return refresh()
            if (reading) putMessage(pending, message)
            setDetail((prev) =>
              prev?.session.id === id
                ? { ...prev, messages: mergeMessages(prev.messages, [message]) }
                : prev,
            )
            if (!message.live) refresh()
          } catch {
            refresh()
          }
        }
      } else setPolling(!demo)
      refresh()
    }
    invalidate.current = refresh
    visibility()
    window.addEventListener('online', visibility)
    window.addEventListener('offline', visibility)
    window.addEventListener('pageshow', visibility)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      ctrl.abort()
      pageRequest.current?.abort()
      pageRequest.current = undefined
      source?.close()
      clearTimeout(timer)
      clearTimeout(retry)
      snapshot?.abort()
      window.removeEventListener('online', visibility)
      window.removeEventListener('offline', visibility)
      window.removeEventListener('pageshow', visibility)
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [id, demo, api])
  useEffect(() => {
    invalidate.current()
  }, [version])
  return {
    detail: detail?.session.id === id ? detail : undefined,
    error,
    older,
    loading,
    read,
    pause: () => pageRequest.current?.abort(),
    polling,
    network,
  }
}
