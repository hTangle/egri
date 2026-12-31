import { tr } from './i18n.ts'
import { useEffect, useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { ChevronDown, Search } from 'lucide-react'
import { ModelMenu, type ModelSelection } from './ModelOptions.tsx'
import './model-picker.css'

type Props = ModelSelection & {
  label?: string
  action?: ReactNode
  onOpen?: () => void
}

export function ModelPicker({ label = tr('模型'), action, onOpen, ...selection }: Props) {
  const { selected, catalog, locked, defaultLabel, select } = selection
  const [expanded, expand] = useState(false)
  const container = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const id = useId()
  const current = catalog.models.find((m) => m.id === selected)
  function close() {
    expand(false)
    trigger.current?.focus({ preventScroll: true })
  }
  useEffect(() => {
    if (!expanded) return
    if (locked) {
      expand(false)
      return
    }
    function outside(e: Event) {
      if (!container.current?.contains(e.target as Node)) expand(false)
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
    }
  }, [expanded, locked])
  useEffect(() => {
    if (expanded) menu.current?.scrollIntoView({ block: 'nearest' })
  }, [expanded, catalog.models.length])
  return (
    <div
      ref={container}
      className="model-picker"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && expanded && !e.nativeEvent.isComposing) {
          e.preventDefault()
          e.stopPropagation()
          close()
        }
      }}
    >
      <div className="between">
        <span>{label}</span>
        {action}
      </div>
      <button
        ref={trigger}
        className="model-picker-trigger"
        type="button"
        role="combobox"
        aria-label={label}
        aria-expanded={expanded}
        aria-controls={expanded ? id : undefined}
        disabled={locked}
        value={selected}
        onClick={() => {
          if (!expanded) onOpen?.()
          expand(!expanded)
        }}
      >
        <Search size={15} aria-hidden="true" />
        <span>
          {current?.label || selected || defaultLabel}
          {current?.label && current.label !== selected && <small>{selected}</small>}
        </span>
        <ChevronDown size={16} aria-hidden="true" />
      </button>
      {expanded && !locked && (
        <div ref={menu} className="model-picker-menu model">
          <ModelMenu
            {...selection}
            listId={id}
            select={(value) => {
              close()
              if (value !== selected) select(value)
            }}
          />
        </div>
      )}
    </div>
  )
}
