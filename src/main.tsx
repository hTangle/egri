import { LanguagePicker } from './LanguagePicker.tsx'
import { initLanguage, useLanguage, tr } from './i18n.ts'
import { brand } from '../shared.ts'
import { copyText } from './clipboard.ts'
import { PageState } from './PageState.tsx'
import { Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Eye, EyeOff } from 'lucide-react'
import { Inbox } from './Inbox.tsx'
import { Navigation, Reveal, canNavigate } from './Navigation.tsx'
import { useRemoteIndex } from './remote.ts'
import { useTaskEvents } from './task-events.ts'
import { fileRoute } from './project-links.ts'
import type { Snapshot } from '../shared.ts'
import { PanelBoundary, lazyPanel } from './PanelBoundary.tsx'
import { UI } from './ui.tsx'
import type { ActionResult, Modal, Page } from './ui.tsx'
import './style.css'
import './workspace.css'
import './workbench.css'
import './appearance.css'
import './conversation.css'
import { takeTransfer, useWorkspaceUpdate, type ReturnView } from './workspace-update.ts'
import { initAppearance } from './appearance.ts'

const disposeLanguage = initLanguage()
if (import.meta.hot) import.meta.hot.dispose(disposeLanguage)
const disposeAppearance = initAppearance()
if (import.meta.hot) import.meta.hot.dispose(disposeAppearance)

const DeviceSummary = lazyPanel(
  async () => ({
    default: (await import('./devices/Devices.tsx')).DeviceSummary,
  }),
  'Devices',
  'DeviceSummary',
)
const Chat = lazyPanel(() => import('./Chat.tsx'))
const Manage = lazyPanel(
  async () => ({ default: (await import('./Manage.tsx')).Manage }),
  'Manage',
  'Manage',
)
const Modals = lazyPanel(
  async () => ({ default: (await import('./Manage.tsx')).Modals }),
  'Manage',
  'Modals',
)
const RemoteThread = lazyPanel(() => import('./RemoteThread.tsx'), 'RemoteThread')
const ProjectDocument = lazyPanel(() => import('./ProjectDocument.tsx'), 'ProjectDocument')
const TaskCenter = lazyPanel(() => import('./TaskCenter.tsx'), 'TaskCenter')
const UsagePage = lazyPanel(() => import('./usage/UsagePage.tsx'), 'UsagePage')

async function request(path: string, body?: unknown) {
  const response = await fetch(
    '/api/' + path,
    body === undefined
      ? {}
      : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
  )
  const data = await response.json()
  if (!response.ok)
    throw Object.assign(
      new Error(typeof data.error === 'string' && data.error ? tr(data.error) : tr('服务不可用')),
      {
        status: response.status,
        runtime: data.runtime,
      },
    )
  return { data, build: response.headers.get('X-Egri-UI') }
}
function remoteRoute() {
  return location.hash.match(/^#remote\/([\w.:-]+)$/)?.[1]
}

type InstallEvent = Event & { prompt: () => Promise<void> }
function Workspace() {
  useLanguage()
  const [data, set] = useState<Snapshot>()
  const [revealKey, setRevealKey] = useState(false)
  const [login, askLogin] = useState<false | 'native' | 'server'>(false)
  const [offline, setOffline] = useState(false)
  const [page, setPage] = useState<Page>('chat')
  const [remoteId, remoteSelect] = useState('')
  const [file, setFile] = useState(() => fileRoute(location.hash))
  const remote = useRemoteIndex(data?.runtime || data?.bridge ? data.me.id : undefined, data?.runtime)
  const [focus, focusSearch] = useState(0)
  const pictureDrafts = useRef(new Map<string, File[]>())
  const drafts = useRef(new Map<string, string>())
  const initial = useRef(true)
  const [dialog, open] = useState<Modal | null>(null)
  const [left, showLeft] = useState(window.innerWidth > 800)
  const [right, showRight] = useState(window.innerWidth > 1120)
  const [toast, show] = useState('')
  const timeout = useRef<number>(0)
  const version = useRef('')
  const [transfer] = useState(() => ({ pending: takeTransfer() }))
  const view = useRef<ReturnView | undefined>(undefined)
  const owner = useRef('')
  const actions = useRef(0)
  const remoteActive = (data?.runtime || data?.bridge) && remoteId && remoteId !== 'auto' ? remoteId : ''
  const updates = useWorkspaceUpdate(() => {
    if (
      !data ||
      owner.current !== data.me.id ||
      login ||
      file ||
      dialog ||
      offline ||
      actions.current ||
      pictureDrafts.current.size ||
      remoteId === 'auto'
    )
      return
    return {
      owner: data.me.id,
      active: remoteActive ? 'remote/' + remoteActive : 'local/' + data.selected,
      left,
      right,
      drafts: drafts.current,
    }
  })
  const selected = useRef(location.hash.includes('/') ? '' : location.hash.slice(1))
  const generation = useRef(0)
  const installEvent = useRef<InstallEvent | null>(null)
  function notify(text: string) {
    show(text)
    clearTimeout(timeout.current)
    timeout.current = window.setTimeout(() => show(''), 3000)
  }
  const reading = useRef(false)
  const dirty = useRef(false)
  const refresh = useCallback(async function readState(force = false): Promise<void> {
    // An event can arrive after the server took its snapshot. Replay one
    // incremental read, without superseding a login or a session switch.
    if (!force && reading.current) {
      dirty.current = true
      return
    }
    reading.current = true
    dirty.current = false
    const ticket = ++generation.current
    try {
      const { data: state, build } = await request(
        'state?' + new URLSearchParams({ id: selected.current, revision: force ? '' : version.current }),
      )
      if (ticket !== generation.current) return
      if (!state.unchanged) {
        if (owner.current && owner.current !== state.me.id) {
          drafts.current.clear()
          pictureDrafts.current.clear()
          view.current = undefined
          open(null)
          remoteSelect('')
          setPage('chat')
        }
        owner.current = state.me.id
        if (initial.current) {
          initial.current = false
          const old = transfer.pending
          transfer.pending = undefined
          if (old && old.owner === state.me.id) {
            drafts.current = new Map(old.drafts)
            showLeft(old.left)
            showRight(old.right)
            view.current = { active: old.active, position: old.position, sidebar: old.sidebar }
          }
          const saved = history.state?.egriPage
          if (canNavigate(saved, state)) setPage(saved)
          const route = remoteRoute()
          if ((state.runtime || state.bridge) && route === 'new') open({ type: 'new' })
          else if ((state.runtime || state.bridge) && route) remoteSelect(route)
          else if ((state.runtime || state.bridge) && !selected.current) remoteSelect('auto')
        }
        setPage((current) => (canNavigate(current, state) ? current : 'chat'))
        set(state)
        version.current = state.revision
        selected.current = state.selected
        askLogin(false)
      }
      setOffline(false)
      updates.current(build)
    } catch (err) {
      if (ticket !== generation.current) return
      if ((err as { status: number }).status === 401) {
        setOffline(false)
        set(undefined)
        askLogin((err as { runtime?: boolean }).runtime ? 'native' : 'server')
        open(null)
        version.current = ''
        initial.current = true
        owner.current = ''
        transfer.pending = undefined
        view.current = undefined
        drafts.current.clear()
        pictureDrafts.current.clear()
        remoteSelect('')
        setPage('chat')
      } else setOffline(true)
    } finally {
      if (ticket === generation.current) {
        reading.current = false
        if (dirty.current && navigator.onLine && !document.hidden && owner.current) void readState()
      }
    }
  }, [])
  useTaskEvents(() => {
    if (page !== 'chat' || remoteId || login || document.hidden || !navigator.onLine) return
    const active = data?.sessions.find((s) => s.id === selected.current)
    if (active?.bot && active.status === 'running') void refresh()
  })
  useEffect(() => {
    if (remoteId === 'auto' && remote.index) {
      const latest = remote.index.sessions.filter((s) => !s.archived).sort((a, b) => b.updated - a.updated)
      const next = latest.find((s) => s.pending) || latest[0]
      const local = data?.sessions.find((s) => s.id === data.selected)
      remoteSelect(next && (next.pending || !local || next.updated >= local.updated) ? next.id : '')
    }
  }, [remoteId, remote.index, data])
  useEffect(() => {
    void refresh(true)
    let stopped = false
    let timer: number
    async function poll() {
      if (!reading.current && navigator.onLine && !document.hidden && !login) await refresh()
      if (!stopped) timer = window.setTimeout(poll, 1300)
    }
    timer = window.setTimeout(poll, 1400)
    function lost() {
      generation.current++
      reading.current = false
      dirty.current = false
      setOffline(true)
    }
    window.addEventListener('offline', lost)
    window.addEventListener('online', visibility)
    window.addEventListener('pageshow', visibility)
    function visibility() {
      if (!document.hidden && navigator.onLine) void refresh(true)
    }
    function shortcut(e: KeyboardEvent) {
      const search = (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k'
      if (!search && e.key !== 'Escape') return
      if (search) e.preventDefault()
      if (document.querySelector('dialog[open], [aria-modal="true"]')) return
      if (search) {
        setPage('chat')
        showLeft(true)
        focusSearch((v) => v + 1)
      }
      if (e.key === 'Escape' && innerWidth <= 1120) {
        if (innerWidth <= 800) showLeft(false)
        showRight(false)
      }
    }
    function installable(e: Event) {
      e.preventDefault()
      installEvent.current = e as InstallEvent
    }
    function resize() {
      showLeft(innerWidth > 800)
      showRight(innerWidth > 1120)
    }
    window.addEventListener('keydown', shortcut)
    const narrow = matchMedia('(max-width: 800px)'),
      compact = matchMedia('(max-width: 1120px)')
    narrow.addEventListener('change', resize)
    compact.addEventListener('change', resize)
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('beforeinstallprompt', installable)
    return () => {
      stopped = true
      clearTimeout(timer)
      window.removeEventListener('keydown', shortcut)
      narrow.removeEventListener('change', resize)
      compact.removeEventListener('change', resize)
      window.removeEventListener('offline', lost)
      window.removeEventListener('online', visibility)
      window.removeEventListener('pageshow', visibility)
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('beforeinstallprompt', installable)
    }
  }, [refresh, login])
  async function act(path: string, input: unknown): Promise<ActionResult | undefined> {
    actions.current++
    try {
      const { data: result } = await request(path, input)
      if (path === 'create' && result.id) {
        selected.current = result.id
        version.current = ''
      }
      if (path === 'simulate' || path === 'update' || path === 'member') remote.refresh()
      if (path === 'logout') {
        selected.current = ''
        setFile(undefined)
        history.replaceState(null, '', '/')
      }
      await refresh(true)
      return result
    } catch (err) {
      notify(err instanceof Error ? err.message : tr('请求失败'))
      if ((err as { status: number }).status === 401) void refresh()
    } finally {
      actions.current--
    }
  }
  const [work, focusWork] = useState<string>()
  // Store navigation on this browser entry only. Opening a shared session URL
  // still leads to chat, and the server's current role gates restored views.
  useEffect(() => {
    if (data && !file && history.state?.egriPage !== page)
      history.replaceState({ ...history.state, egriPage: page }, '')
  }, [page, !!data, file])
  function go(p: Page, id?: string) {
    focusWork(id)
    setPage(p)
    if (p !== 'chat') focusSearch(0)
    open(null)
    if (innerWidth <= 800) showLeft(false)
    if (innerWidth <= 1120) showRight(false)
  }
  function selectRemote(id: string) {
    if (data?.sessions.some((s) => s.id === selected.current && s.inbox)) {
      selected.current = ''
      version.current = ''
      void refresh(true)
    }
    remoteSelect(id)
    history.replaceState(null, '', '#remote/' + id)
    go('chat')
  }
  function select(id: string) {
    remoteSelect('')
    selected.current = id
    version.current = ''
    history.replaceState(null, '', '#' + id)
    go('chat')
    void refresh(true)
  }
  // Opening a link to another thread in this tab only changes the fragment.
  // Keep the workbench mounted so drafts survive the round trip.
  useEffect(() => {
    function followLink() {
      const link = fileRoute(location.hash)
      setFile(link)
      if (link || !data) return
      const route = remoteRoute()
      if (route && (data?.runtime || data?.bridge)) {
        if (route === 'new') open({ type: 'new' })
        else selectRemote(route)
        return
      }
      const id = location.hash.slice(1)
      if (data?.sessions.some((s) => s.id === id)) select(id)
    }
    window.addEventListener('hashchange', followLink)
    return () => window.removeEventListener('hashchange', followLink)
  }, [data])
  function install() {
    if (!installEvent.current) return open({ type: 'install' })
    void installEvent.current.prompt()
    installEvent.current = null
  }
  async function copy(v: string) {
    try {
      await copyText(v)
      notify(tr('已复制'))
    } catch {
      notify(tr('复制失败，请手动选择文本'))
    }
  }
  const tip =
    toast || offline ? (
      <div className="toast" role="status">
        {toast || (navigator.onLine ? tr('连接中断，正在重试…') : tr('设备已离线，联网后自动同步'))}
      </div>
    ) : null
  useEffect(() => {
    if (toast && dialog) {
      const container = document.querySelector('dialog[open] .dialog-content')
      const el = document.createElement('div')
      el.className = 'toast'
      el.textContent = toast
      container?.append(el)
      return () => el.remove()
    }
  }, [toast, dialog])
  if (!data)
    return (
      <div className="splash">
        {login && tip}
        {login ? (
          <form
            className="login stack"
            onSubmit={async (e) => {
              e.preventDefault()
              setRevealKey(false)
              await act('login', { token: new FormData(e.currentTarget).get('token') })
            }}
          >
            <div className="wordmark">
              <img src={brand.icon} alt="" />
              {brand.name}
            </div>
            <h2>{tr('登录工作台')}</h2>
            <label htmlFor="login-key">{tr('个人访问密钥')}</label>
            <div className="key-entry">
              <input
                id="login-key"
                type={revealKey ? 'text' : 'password'}
                required
                name="token"
                placeholder={tr('请输入访问密钥')}
                autoComplete="current-password"
              />
              <button
                className="icon"
                type="button"
                aria-label={revealKey ? tr('隐藏密钥') : tr('显示密钥')}
                onClick={() => setRevealKey((v) => !v)}
              >
                {revealKey ? <EyeOff size={17} /> : <Eye size={17} />}
              </button>
            </div>
            <button className="btn primary">{tr('登录')}</button>
            <p className="muted">
              {login === 'native'
                ? tr('管理员可在服务启动时指定的 .env 文件中查看 ADMIN_KEY。')
                : tr('请向管理员获取个人访问密钥。')}
            </p>
            <LanguagePicker />
          </form>
        ) : offline ? (
          <PageState
            kind="error"
            title={navigator.onLine ? tr('工作台暂时连接不上') : tr('设备已离线')}
            detail={tr('连接恢复后会自动打开，也可以手动重试。')}
            action={() => refresh(true)}
            label={tr('重新连接')}
          />
        ) : (
          <PageState title={tr('正在连接工作台…')} />
        )}
      </div>
    )
  const menu = !left ? <Reveal show={() => showLeft(true)} /> : null
  const panel = { menu, detail: right, showDetail: showRight }
  const active = remoteActive ? 'remote/' + remoteActive : 'local/' + data.selected
  return (
    <UI.Provider
      key={data.me.id}
      value={{
        data,
        act,
        open,
        select,
        selectRemote,
        go,
        copy,
        install,
        notify,
        remote,
        returnView: view.current,
        drafts: drafts.current,
        pictureDrafts: pictureDrafts.current,
      }}
    >
      {file ? (
        <PanelBoundary key={file.id + '/' + file.path}>
          <Suspense
            fallback={
              <main className="empty">
                <PageState title={tr('正在打开文件…')} />
              </main>
            }
          >
            <ProjectDocument key={file.id + '/' + file.path} link={file} />
          </Suspense>
        </PanelBoundary>
      ) : (
        <div className="workspace">
          <Navigation
            page={page}
            left={left}
            toggle={() => {
              if (innerWidth <= 1120) showRight(false)
              showLeft((v) => !v)
            }}
          />
          <div className="desk">
            {page === 'chat' ? (
              <>
                <Inbox active={active} left={left} hide={() => showLeft(false)} focus={focus} />
                {remoteId === 'auto' && (data.runtime || data.bridge) && !remote.error ? (
                  <main className="empty">
                    <PageState title={tr('正在同步会话…')} />
                  </main>
                ) : remoteActive.startsWith('peer:') ? (
                  <PanelBoundary key={remoteActive}>
                    <Suspense
                      fallback={
                        <main className="empty">
                          <PageState title={tr('正在读取设备…')} />
                        </main>
                      }
                    >
                      <DeviceSummary id={remoteActive} menu={menu} />
                    </Suspense>
                  </PanelBoundary>
                ) : remoteActive ? (
                  <PanelBoundary key={remoteActive}>
                    <Suspense
                      fallback={
                        <main className="empty">
                          <PageState title={tr('正在读取会话…')} />
                        </main>
                      }
                    >
                      <RemoteThread
                        id={remoteActive}
                        {...panel}
                        modal={dialog?.type === 'remote' ? dialog : undefined}
                      />
                    </Suspense>
                  </PanelBoundary>
                ) : (
                  <PanelBoundary key="chat">
                    <Suspense
                      fallback={
                        <main className="empty">
                          <PageState title={tr('正在读取会话…')} />
                        </main>
                      }
                    >
                      <Chat {...panel} />
                    </Suspense>
                  </PanelBoundary>
                )}
              </>
            ) : page === 'tasks' ? (
              <PanelBoundary key="tasks">
                <Suspense
                  fallback={
                    <main className="empty">
                      <PageState title={tr('正在读取任务…')} />
                    </main>
                  }
                >
                  {data.runtime && !data.demo && data.me.id === 'admin' && data.me.role === 'admin' ? (
                    <TaskCenter key={work} initial={work} />
                  ) : (
                    <main className="empty">
                      <PageState kind="locked" title={tr('仅工作台所有者可查看任务')} />
                    </main>
                  )}
                </Suspense>
              </PanelBoundary>
            ) : page === 'usage' ? (
              <PanelBoundary key="usage">
                <Suspense
                  fallback={
                    <main className="empty">
                      <PageState title={tr('正在加载 Token 统计…')} />
                    </main>
                  }
                >
                  {!data.demo && data.me.id === 'admin' && data.me.role === 'admin' ? (
                    <UsagePage />
                  ) : (
                    <main className="empty">
                      <PageState kind="locked" title={tr('仅工作台所有者可查看 Token 统计')} />
                    </main>
                  )}
                </Suspense>
              </PanelBoundary>
            ) : (
              <PanelBoundary key={page}>
                <Suspense
                  fallback={
                    <main className="empty">
                      <PageState title={tr('正在读取设置…')} />
                    </main>
                  }
                >
                  <Manage page={page} />
                </Suspense>
              </PanelBoundary>
            )}
          </div>
          {dialog && dialog.type !== 'remote' && (
            <PanelBoundary key={dialog.type} modal>
              <Suspense fallback={null}>
                <Modals modal={dialog} />
              </Suspense>
            </PanelBoundary>
          )}
          {!dialog && tip}
        </div>
      )}
    </UI.Provider>
  )
}
// Vite can re-evaluate this entry when shared state or transcript helpers change.
const root: ReturnType<typeof createRoot> =
  import.meta.hot?.data.root ?? createRoot(document.getElementById('root')!)
if (import.meta.hot) import.meta.hot.data.root = root
// A shared link must never bootstrap a workbench, even in a logged-in browser.
if (new URLSearchParams(location.search).get('preview') === 'shared') {
  const SharedPreview = lazyPanel(() => import('./SharedPreview.tsx'), 'SharedPreview')
  root.render(
    <PanelBoundary>
      <Suspense fallback={<PageState title={tr('正在打开分享…')} />}>
        <SharedPreview />
      </Suspense>
    </PanelBoundary>,
  )
} else {
  root.render(<Workspace />)
  if ('serviceWorker' in navigator && import.meta.env.PROD) void navigator.serviceWorker.register('/sw.js')
}
