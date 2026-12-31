import { tr } from './i18n.ts'
import { useRef, useLayoutEffect, useState } from 'react'
import { Expand, Monitor, Smartphone, Maximize2, Minimize2 } from 'lucide-react'

function Canvas({ html }: { html: string }) {
  const sent = useRef(false)
  return (
    <iframe
      title={tr('交互原型')}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      src="/api/runtime/prototype-frame"
      onLoad={(event) => {
        // The sandbox has an opaque origin. Never send the source again on navigation.
        if (sent.current) return
        sent.current = true
        event.currentTarget.contentWindow?.postMessage(html, '*')
      }}
    />
  )
}

export function Prototype({ html, version }: { html: string; version: string }) {
  const [width, setWidth] = useState(0)
  const [wide, expand] = useState(false)
  const [bounds, measure] = useState({ width: 0, height: 0 })
  const surface = useRef<HTMLDivElement>(null)
  const area = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => measure(entry.contentRect))
    observer.observe(area.current!)
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    if (!wide) return
    const target = surface.current!
    if (typeof target.showPopover === 'function') {
      target.popover = 'manual'
      target.showPopover()
    }
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') expand(false)
    }
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('keydown', escape)
      if (target.popover) {
        target.hidePopover()
        target.removeAttribute('popover')
      }
    }
  }, [wide])
  const scale = width && bounds.width ? Math.min(1, bounds.width / width) : 1
  return (
    <div ref={surface} className={'prototype' + (wide ? ' expanded' : '')}>
      <div className="prototype-toolbar">
        <div role="group" aria-label={tr('预览尺寸')}>
          {(
            [
              [0, tr('自适应'), Expand],
              [1440, tr('桌面'), Monitor],
              [390, tr('手机'), Smartphone],
            ] as const
          ).map(([value, label, Icon]) => (
            <button
              key={value}
              type="button"
              aria-pressed={width === value}
              onClick={() => setWidth(value)}
            >
              <Icon size={14} />
              {label}
            </button>
          ))}
        </div>
        <small>
          {width || Math.round(bounds.width)} px · {Math.round(scale * 100)}%
        </small>
        <button
          className="icon"
          title={wide ? tr('退出全屏预览') : tr('全屏预览')}
          onClick={() => expand(!wide)}
        >
          {wide ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
        </button>
      </div>
      <div className="prototype-area" ref={area}>
        <div
          style={{
            width: width || '100%',
            height: bounds.height / scale,
            transform: 'scale(' + scale + ')',
          }}
        >
          <Canvas key={version} html={html} />
        </div>
      </div>
    </div>
  )
}
