import { tr } from './i18n.ts'
import { Component, lazy, useEffect, type ComponentType, type ReactNode } from 'react'
import { PageState } from './PageState.tsx'
import { useUI } from './ui.tsx'

// Only retry module loading. Never re-run a form action or a request made by a mounted component.
class LoadFailure extends Error {
  reset: () => void
  constructor(reset: () => void) {
    super('Panel module unavailable')
    this.reset = reset
  }
}

export function lazyPanel<P extends object>(
  load: () => Promise<{ default: ComponentType<P> }>,
  chunk?: string,
  entry = 'default',
) {
  // Chromium caches a failed module fetch for the lifetime of a document.
  // Only retry the requested build asset, never a URL supplied by an error.
  let retry: URL | undefined
  let attempt = 0
  async function request() {
    if (retry) {
      retry.searchParams.set('retry', String(++attempt))
      const module = await import(/* @vite-ignore */ retry.href)
      if (typeof module[entry] !== 'function') throw new Error('Missing panel export')
      return { default: module[entry] as ComponentType<P> }
    }
    try {
      return await load()
    } catch (error) {
      if (chunk && error instanceof TypeError) {
        for (const link of document.querySelectorAll<HTMLLinkElement>('link[rel="modulepreload"]')) {
          const url = new URL(link.href)
          if (
            url.origin === location.origin &&
            new RegExp('^/assets/' + chunk + '-[\\w-]+\\.js$').test(url.pathname) &&
            error.message.includes(url.href)
          ) {
            retry = url
            break
          }
        }
      }
      throw error
    }
  }
  const create = () =>
    lazy(async () => {
      try {
        return await request()
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 320))
        try {
          return await request()
        } catch {
          // React.lazy also caches rejected imports. Reset only after React
          // commits the fallback, so a persistent failure cannot spin.
          throw new LoadFailure(() => {
            Panel = create()
          })
        }
      }
    })
  let Panel = create()
  return function DeferredPanel(props: P) {
    return <Panel {...props} />
  }
}

function CloseFailedWindow({ resource }: { resource: boolean }) {
  const { open, notify } = useUI()
  useEffect(() => {
    open(null)
    notify(resource ? tr('窗口资源加载失败，请重新打开。') : tr('窗口显示异常，已返回工作台。'))
  }, [open, notify, resource])
  return null
}

// Keep the workspace, navigation and in-memory drafts mounted on panel failure.
export class PanelBoundary extends Component<{ children: ReactNode; modal?: boolean }> {
  state = { failed: false, resource: false }
  static getDerivedStateFromError(error: unknown) {
    return { failed: true, resource: error instanceof LoadFailure }
  }
  componentDidCatch(error: unknown) {
    if (error instanceof LoadFailure) error.reset()
  }
  render() {
    if (!this.state.failed) return this.props.children
    if (this.props.modal) return <CloseFailedWindow resource={this.state.resource} />
    return (
      <main className="empty">
        <PageState
          kind="error"
          title={tr('暂时无法显示此页面')}
          detail={
            this.state.resource
              ? tr('页面资源未能加载，请检查连接后重试。')
              : tr('页面显示异常，请重新打开。')
          }
          label={tr('重试')}
          action={() => this.setState({ failed: false, resource: false })}
        />
      </main>
    )
  }
}
