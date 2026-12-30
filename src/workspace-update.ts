import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'

const handoff = 'egri.ui.handoff'
const composer = '.composer textarea, .peer-compose textarea'
type Position = {
  top: number
  bottom: boolean
  anchor?: string
  offset: number
  // Limit history recovery to pages that were already loaded.
  count: number
  caret?: [number, number, number]
}
type Workspace = {
  owner: string
  active: string
  left: boolean
  right: boolean
  drafts: Map<string, string>
}
type Transfer = Omit<Workspace, 'drafts'> & {
  drafts: [string, string][]
  time: number
  url: string
  sidebar?: number
  position?: Position
}

function currentBuild() {
  return document.querySelector<HTMLMetaElement>('meta[name="egri-ui"]')?.content
}

// Consume once, before loading any conversation. Only the authenticated owner
// may adopt the transfer. The URL and history entry also have to match.
export function takeTransfer(): Transfer | undefined {
  try {
    const value = sessionStorage.getItem(handoff)
    if (!value) return
    sessionStorage.removeItem(handoff)
    const saved: Transfer = JSON.parse(value)
    if (
      saved.time !== history.state?.egriSwap?.time ||
      saved.url !== location.href ||
      Date.now() - saved.time > 120000 ||
      !Array.isArray(saved.drafts) ||
      !saved.drafts.every(
        (pair) => Array.isArray(pair) && pair.length === 2 && pair.every((v) => typeof v === 'string'),
      )
    )
      return
    return saved
  } catch {
    return
  }
}

function capture(stream: HTMLElement): Position {
  const top = stream.getBoundingClientRect().top
  const bottom = stream.scrollHeight - stream.scrollTop - stream.clientHeight < 3
  const anchor = bottom
    ? undefined
    : Array.from(stream.querySelectorAll<HTMLElement>('[data-turn-id]')).find(
        (el) => el.getBoundingClientRect().bottom > top,
      )
  const input = document.querySelector<HTMLTextAreaElement>(composer)
  return {
    top: stream.scrollTop,
    bottom,
    anchor: anchor?.dataset.turnId,
    offset: anchor ? anchor.getBoundingClientRect().top - top : 0,
    count: Number(stream.dataset.loaded) || 0,
    caret:
      input && input === document.activeElement
        ? [input.selectionStart, input.selectionEnd, input.scrollTop]
        : undefined,
  }
}

function saveAndReload(state: Workspace, version: string, stream: HTMLElement | null) {
  const { active, drafts } = state
  const time = Date.now()
  const url = new URL(location.href)
  // Pin implicit "latest" selections, even if another session finishes first.
  if (active && active !== 'local/') url.hash = active.replace(/^local\//, '')
  const transfer: Transfer = {
    ...state,
    drafts: [...drafts],
    time,
    url: url.href,
    sidebar: document.querySelector('.project-list')?.scrollTop,
    position: stream ? capture(stream) : undefined,
  }
  try {
    sessionStorage.setItem(handoff, JSON.stringify(transfer))
    history.replaceState(
      { ...history.state, egriSwap: { time, version, from: currentBuild() } },
      '',
      url.href,
    )
    location.reload()
  } catch {
    // Storage can be full or disabled. Keep working in this tab instead.
    try {
      sessionStorage.removeItem(handoff)
    } catch {
      /* storage unavailable */
    }
  }
}

// Fetch only same-origin hashed entry assets from the new HTML, never execute
// script from the version check. A partially published build must not strand the tab.
async function available(version: string) {
  const signal = AbortSignal.timeout(10000)
  const response = await fetch('/', { cache: 'no-store', signal, redirect: 'error' })
  if (!response.ok) return false
  const html = await response.text()
  if (!html.includes('<meta name="egri-ui" content="' + version + '"')) return false
  const assets = Array.from(html.matchAll(/(?:src|href)="(\/assets\/[\w-]+\.(js|css))"/g))
  if (!assets.some((m) => m[2] === 'js')) return false
  const checks = await Promise.all(
    assets.map(async ([, path, kind]) => {
      const asset = await fetch(path, { signal, redirect: 'error' })
      const type = asset.headers.get('content-type') ?? ''
      return (
        asset.ok &&
        type.includes(kind === 'js' ? 'javascript' : 'css') &&
        (await asset.arrayBuffer()).byteLength > 0
      )
    }),
  )
  return checks.every(Boolean)
}

// Called from the existing authenticated state sync, including unchanged
// responses. No update timer, model call, task control or form submission.
export function useWorkspaceUpdate(snapshot: () => Workspace | undefined) {
  const read = useRef(snapshot)
  useLayoutEffect(() => {
    read.current = snapshot
  })
  const check = useRef<(version: string | null) => void>(() => {})
  useEffect(() => {
    const current = currentBuild()
    if (!current) return
    let quietSince = Date.now(),
      composing = false,
      held = false
    const events = new AbortController()
    const options = { capture: true, passive: true, signal: events.signal }
    const activity = () => {
      quietSince = Date.now()
    }
    for (const event of [
      'input',
      'keydown',
      'wheel',
      'touchmove',
      'click',
      'visibilitychange',
      'online',
      'offline',
    ])
      window.addEventListener(event, activity, options)
    window.addEventListener(
      'compositionstart',
      () => {
        composing = true
      },
      options,
    )
    window.addEventListener(
      'compositionend',
      () => {
        composing = false
        activity()
      },
      options,
    )
    window.addEventListener(
      'pointerdown',
      () => {
        held = true
      },
      options,
    )
    const release = () => {
      held = false
      activity()
    }
    for (const e of ['pointerup', 'pointercancel', 'blur']) window.addEventListener(e, release, options)

    let candidate = '',
      ready = '',
      checking = false
    let nextTry = 0
    check.current = (version) => {
      if (!version || current === version || !/^[a-f0-9]{20}$/.test(version)) {
        candidate = ready = ''
        return
      }
      if (candidate !== version) {
        candidate = version
        ready = ''
        nextTry = 0
      }
      const prior = history.state?.egriSwap
      if (
        checking ||
        document.hidden ||
        !navigator.onLine ||
        Date.now() < nextTry ||
        (prior?.version === version && prior.from === current)
      )
        return
      if (ready !== version) {
        checking = true
        nextTry = Date.now() + 15000
        // Don't leave a usable tab for a stale reverse proxy or an incomplete rollout.
        void available(version)
          .then((ok) => {
            if (candidate === version && ok) {
              ready = version
              nextTry = 0
            }
          })
          .catch(() => {
            /* Retry on a future successful state sync. */
          })
          .finally(() => {
            checking = false
          })
        return
      }
      if (composing || held || Date.now() - quietSince < 3500) return
      const state = read.current()
      if (
        !state ||
        document.querySelector(
          'dialog[open],[aria-modal="true"],[data-update-blocked="true"],.question-card,.review-card,.step-info,.document-panel,.memory-activity,.inbox-search',
        )
      )
        return
      const field = document.activeElement
      if (!field?.matches(composer) && window.getSelection()?.isCollapsed === false) return
      if (Array.from(document.querySelectorAll('textarea')).some((el) => !el.matches(composer) && el.value))
        return
      if (field?.matches('input,textarea,select,[contenteditable=true]') && !field.matches(composer)) return
      const stream = document.querySelector<HTMLElement>('[data-update-thread]')
      if (stream && stream.dataset.updateThread !== state.active) return
      if (history.state?.egriPage === 'chat' && state.active !== 'local/' && !stream) return
      nextTry = Date.now() + 60000
      saveAndReload(state, version, stream)
    }
    return () => {
      events.abort()
      check.current = () => {}
    }
  }, [])
  return check
}

export type ReturnView = { active: string; position?: Position; sidebar?: number }
export function useReturnPosition(
  view: ReturnView | undefined,
  active: string | undefined,
  ref: RefObject<HTMLDivElement | null>,
  follow: RefObject<boolean>,
  loadOlder?: (anchor: string, count: number) => Promise<void>,
) {
  const [requested, setRequested] = useState(false)
  const earlier = useRef(loadOlder)
  useLayoutEffect(() => {
    earlier.current = loadOlder
  })
  useLayoutEffect(() => {
    const el = ref.current
    const saved = view?.position
    if (!el || !active || !saved || view.active !== active) return
    const anchor = saved.anchor
      ? Array.from(el.querySelectorAll<HTMLElement>('[data-turn-id]')).find(
          (n) => n.dataset.turnId === saved.anchor,
        )
      : undefined
    if (!anchor && saved.anchor && saved.count && earlier.current && !requested) {
      follow.current = false
      void earlier.current(saved.anchor, saved.count).finally(() => setRequested(true))
      return
    }
    view.position = undefined
    follow.current = saved.bottom
    const restore = () => {
      if (saved.bottom) el.scrollTop = el.scrollHeight
      else if (anchor?.isConnected)
        el.scrollTop += anchor.getBoundingClientRect().top - el.getBoundingClientRect().top - saved.offset
      else el.scrollTop = saved.top
    }
    const box = document.querySelector<HTMLTextAreaElement>(composer)
    if (saved.caret && box && document.activeElement === document.body) {
      box.focus({ preventScroll: true })
      box.setSelectionRange(saved.caret[0], saved.caret[1])
      box.scrollTop = saved.caret[2]
    }
    restore()
    const watch = new ResizeObserver(restore)
    watch.observe(el)
    const rows = el.querySelector('.turns')
    if (rows) watch.observe(rows)
    const events = new AbortController()
    const stop = () => {
      watch.disconnect()
      events.abort()
      clearTimeout(timer)
    }
    const timer = window.setTimeout(stop, 2500)
    for (const e of ['wheel', 'pointerdown', 'touchstart', 'keydown'])
      window.addEventListener(e, stop, { capture: true, passive: true, signal: events.signal })
    return stop
  }, [active, view, ref, follow, requested])
}
