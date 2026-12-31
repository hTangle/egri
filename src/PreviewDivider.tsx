import { tr } from './i18n.ts'
import { useLayoutEffect, useRef } from 'react'

const storageKey = 'egri.preview.percent'

export function PreviewDivider() {
  const handle = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const divider = handle.current!
    const panel = divider.parentElement!
    const layout = panel.parentElement!
    let offset = 0
    let previous: string | undefined
    function measure() {
      const width = layout.clientWidth
      if (width < 820) return
      divider.setAttribute('aria-valuemin', String(Math.round(36000 / width)))
      divider.setAttribute('aria-valuemax', String(Math.round(100 - 40000 / width)))
      divider.setAttribute('aria-valuenow', String(Math.round((panel.offsetWidth * 100) / width)))
    }
    function change(pixels: number) {
      const width = layout.clientWidth
      if (width < 820) return
      const percent = (100 * Math.min(width - 400, Math.max(360, pixels))) / width
      layout.style.setProperty('--preview-share', percent + '%')
    }
    function save() {
      try {
        localStorage.setItem(storageKey, layout.style.getPropertyValue('--preview-share'))
      } catch {
        /* private browsing */
      }
    }
    function reset() {
      layout.style.setProperty('--preview-share', '46%')
      save()
    }
    function start(event: PointerEvent) {
      if (event.button !== 0 || !event.isPrimary) return
      previous = layout.style.getPropertyValue('--preview-share')
      offset = event.clientX - panel.getBoundingClientRect().left
      divider.setPointerCapture(event.pointerId)
      layout.classList.add('resizing-document')
    }
    function move(event: PointerEvent) {
      if (divider.hasPointerCapture(event.pointerId))
        change(layout.getBoundingClientRect().right - event.clientX + offset)
    }
    function stop(event: PointerEvent) {
      if (previous === undefined) return
      if (event.type === 'pointercancel') layout.style.setProperty('--preview-share', previous)
      else save()
      previous = undefined
      layout.classList.remove('resizing-document')
    }
    function key(event: KeyboardEvent) {
      const delta = event.shiftKey ? 80 : 20
      if (event.key === 'ArrowLeft') change(panel.offsetWidth + delta)
      else if (event.key === 'ArrowRight') change(panel.offsetWidth - delta)
      else if (event.key === 'Home') change(360)
      else if (event.key === 'End') change(layout.clientWidth)
      else if (event.key === 'Enter') reset()
      else return
      event.preventDefault()
      save()
    }
    try {
      const saved = localStorage.getItem(storageKey)
      if (saved && /^\d+(\.\d+)?%$/.test(saved)) layout.style.setProperty('--preview-share', saved)
    } catch {
      /* use the CSS default */
    }
    const observer = new ResizeObserver(measure)
    observer.observe(panel)
    observer.observe(layout)
    divider.addEventListener('pointerdown', start)
    divider.addEventListener('pointermove', move)
    divider.addEventListener('lostpointercapture', stop)
    divider.addEventListener('pointercancel', stop)
    divider.addEventListener('keydown', key)
    divider.addEventListener('dblclick', reset)
    return () => {
      observer.disconnect()
      divider.removeEventListener('pointerdown', start)
      divider.removeEventListener('pointermove', move)
      divider.removeEventListener('lostpointercapture', stop)
      divider.removeEventListener('pointercancel', stop)
      divider.removeEventListener('keydown', key)
      divider.removeEventListener('dblclick', reset)
      layout.classList.remove('resizing-document')
    }
  }, [])
  return (
    <div
      ref={handle}
      className="document-divider"
      role="separator"
      tabIndex={0}
      aria-label={tr('调整文档预览宽度')}
      aria-orientation="vertical"
      title={tr('拖动或按左右方向键调整宽度，双击恢复默认')}
    />
  )
}
