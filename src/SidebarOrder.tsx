import { tr } from './i18n.ts'
import { useRef, useState } from 'react'
import type { DragEvent, KeyboardEvent } from 'react'
import { ArrowDown, ArrowUp } from 'lucide-react'
import { moveBeforeOrAfter } from './sessions.ts'

// Keep drag state private to each list. Never put paths or conversation ids on the clipboard.
export function useOrder(visible: string[], saved: string[], commit: (order: string[]) => void) {
  const source = useRef<string | null>(null)
  const [landing, setLanding] = useState<{ key: string; after: boolean }>()
  function stop() {
    source.current = null
    setLanding(undefined)
  }
  function move(key: string, target: string, after: boolean) {
    const order = [...new Set([...visible, ...saved])]
    commit(moveBeforeOrAfter(order, key, target, after))
  }
  function position(e: DragEvent) {
    const rect = e.currentTarget.getBoundingClientRect()
    return e.clientY > rect.top + rect.height / 2
  }
  return (key: string) => {
    const index = visible.indexOf(key)
    const up = index > 0 ? () => move(key, visible[index - 1], false) : undefined
    const down =
      index >= 0 && index < visible.length - 1 ? () => move(key, visible[index + 1], true) : undefined
    return {
      up,
      down,
      bind: {
        draggable: !!(up || down),
        'data-insert': landing?.key === key ? (landing.after ? 'after' : 'before') : undefined,
        onKeyDown(e: KeyboardEvent) {
          if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return
          e.preventDefault()
          if (e.key === 'ArrowUp') up?.()
          else down?.()
        },
        onDragStart(e: DragEvent) {
          source.current = key
          e.dataTransfer.effectAllowed = 'move'
          e.dataTransfer.setData('application/x-egri-order', 'move')
        },
        onDragOver(e: DragEvent) {
          if (!source.current || source.current === key) return
          e.preventDefault()
          const after = position(e)
          if (landing?.key !== key || landing.after !== after) setLanding({ key, after })
        },
        onDragLeave(e: DragEvent) {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setLanding(undefined)
        },
        onDrop(e: DragEvent) {
          const from = source.current
          if (!from || !visible.includes(from)) return
          e.preventDefault()
          if (key !== from) move(from, key, position(e))
          stop()
        },
        onDragEnd: stop,
      },
    }
  }
}
export type RowOrder = ReturnType<ReturnType<typeof useOrder>>
export function MoveActions({ order }: { order?: RowOrder }) {
  if (!order?.up && !order?.down) return null
  return (
    <>
      {order.up && (
        <button onClick={order.up}>
          <ArrowUp />
          {tr('上移')}
        </button>
      )}
      {order.down && (
        <button onClick={order.down}>
          <ArrowDown />
          {tr('下移')}
        </button>
      )}
    </>
  )
}
