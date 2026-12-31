import { tr } from './i18n.ts'
import { useId, useLayoutEffect, useRef, useState } from 'react'
import { Check, Search } from 'lucide-react'
import { modelPattern } from '../shared.ts'
import type { RemoteCatalog, RemoteModel } from '../shared.ts'

export type ModelSelection = {
  catalog: RemoteCatalog
  selected: string
  locked: boolean
  select: (id: string) => void
  defaultLabel?: string
  source?: string
  allowCustom?: boolean
  note?: (id: string) => string | undefined
}

function detail(m: RemoteModel) {
  if (m.hidden) return tr('CLI 默认隐藏，可能无法调用')
  if (m.aliasFor) return tr('指向 ') + m.aliasFor
}

function normalize(text: string) {
  return text.normalize('NFKC').toLowerCase()
}

export function ModelMenu({
  catalog,
  selected,
  locked,
  select,
  defaultLabel = tr('默认模型'),
  source = tr('CLI 模型'),
  allowCustom,
  note,
  listId,
}: ModelSelection & { listId?: string }) {
  const localId = useId()
  const id = listId ?? localId
  const [filter, search] = useState('')
  const [cursor, move] = useState<string>()
  const list = useRef<HTMLDivElement>(null)
  const typed = filter.trim()
  const terms = normalize(typed).split(/\s+/)
  const matches = (m: RemoteModel) => {
    if (!typed) return true
    const text = normalize([m.id, m.label, m.aliasFor].join(' '))
    return terms.every((t) => text.includes(t))
  }
  const models = catalog.models.filter((m) => m.id)
  if (selected && !models.some((m) => m.id === selected)) models.unshift({ id: selected, efforts: [] })
  const visible = models.filter(matches)
  const groups = [
    { title: tr('已配置模型'), rows: visible.filter((m) => m.configured && !m.hidden) },
    { title: source, rows: visible.filter((m) => !m.configured && !m.hidden && !m.aliasFor) },
    { title: tr('CLI 别名'), rows: visible.filter((m) => !m.configured && !m.hidden && m.aliasFor) },
    { title: tr('CLI 默认隐藏'), rows: visible.filter((m) => m.hidden) },
  ].filter((g) => g.rows.length)
  const fallback = { id: '', label: defaultLabel, efforts: [] }
  const rows = groups.flatMap((g) => g.rows)
  if (matches(fallback)) rows.unshift(fallback)
  const exact =
    visible.find((m) => m.id === typed) ?? visible.find((m) => normalize(m.id) === normalize(typed))
  const custom = allowCustom && modelPattern.test(typed) && !typed.includes('://') && !exact
  if (custom) rows.push({ id: typed, label: tr('使用自定义 ID'), efforts: [] })

  const focused =
    cursor !== undefined && rows.some((m) => m.id === cursor)
      ? cursor
      : typed
        ? (exact ?? rows[0])?.id
        : selected
  const index = rows.findIndex((m) => m.id === focused)
  useLayoutEffect(() => {
    const el = list.current
    const target = el?.querySelector<HTMLElement>('[data-current]')
    if (!el || !target) return
    if (index === 0) {
      el.scrollTop = 0
      return
    }
    const bounds = el.getBoundingClientRect()
    const item = target.getBoundingClientRect()
    if (item.top < bounds.top) el.scrollTop -= bounds.top - item.top
    if (item.bottom > bounds.bottom) el.scrollTop += item.bottom - bounds.bottom
  }, [index, filter, rows.length])

  const headings = new Map(groups.map((g) => [g.rows[0].id, g]))
  return (
    <>
      <div className="model-search-box">
        <Search size={15} aria-hidden="true" />
        <input
          type="search"
          className="model-search"
          value={filter}
          onChange={(e) => {
            search(e.target.value)
            move(undefined)
          }}
          placeholder={allowCustom ? tr('搜索模型或输入完整 ID') : tr('搜索名称、模型 ID 或别名')}
          autoFocus
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          aria-label={tr('搜索模型')}
          aria-controls={id}
          aria-activedescendant={index >= 0 ? id + '-' + index : undefined}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter') {
              e.preventDefault()
              if (!locked && index >= 0) select(rows[index].id)
            } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault()
              if (!rows.length) return
              const next = index + (e.key === 'ArrowDown' ? 1 : -1)
              move(rows[(next + rows.length) % rows.length].id)
            }
          }}
        />
        {!!models.length && (
          <span aria-live="polite">
            {typed ? visible.length + ' / ' : ''}
            {models.length} {tr('项')}
          </span>
        )}
      </div>
      <div className="run-items" role="listbox" aria-label={tr('可选模型')} id={id} ref={list}>
        {rows.map((m, i) => {
          const heading = headings.get(m.id)
          const hint = detail(m) || note?.(m.id)
          return (
            <div role="presentation" key={m.id}>
              {heading && (groups.length > 1 || heading.title !== tr('CLI 模型')) && (
                <div className="model-section">
                  {heading.title} · {heading.rows.length}
                </div>
              )}
              <button
                type="button"
                role="option"
                tabIndex={-1}
                id={id + '-' + i}
                value={m.id}
                disabled={locked}
                aria-selected={m.id === selected}
                data-current={index === i || undefined}
                onClick={() => select(m.id)}
              >
                <span>
                  <span>{m.label || m.id}</span>
                  {m.label && m.id && m.label !== m.id && <small>{m.id}</small>}
                  {hint && <small>{hint}</small>}
                </span>
                {m.id === selected && <Check size={15} />}
              </button>
            </div>
          )
        })}
        {!rows.length && (
          <div className="model-section" role="status">
            {tr('没有匹配的模型，请换个关键词')}
          </div>
        )}
      </div>
    </>
  )
}
