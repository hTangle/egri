import { tr } from './i18n.ts'
import { useRef, useState } from 'react'
import { ChevronDown, ChevronRight, Copy, Ellipsis, Folder, History, SquarePen, Trash2 } from 'lucide-react'
import { needsAction } from './sessions.ts'
import type { SidebarSection } from './sessions.ts'
import { QuickMenu } from './SessionRow.tsx'
import { MoveActions } from './SidebarOrder.tsx'
import type { RowOrder } from './SidebarOrder.tsx'
import { useUI } from './ui.tsx'

export function ProjectBar({
  block,
  hidden,
  selected,
  toggle,
  create,
  remove,
  order,
}: {
  block: SidebarSection
  hidden: boolean
  selected?: boolean
  toggle: () => void
  create: (section: SidebarSection, history?: boolean) => void
  remove?: () => void
  order: RowOrder
}) {
  const { data, copy, open } = useUI()
  const [menu, show] = useState(false)
  const options = useRef<HTMLButtonElement>(null)
  const { title, path, hint, start, items } = block
  const actionable = items.filter(needsAction).length
  const empty = selected === undefined && !items.length && !!start
  return (
    <div
      className="project-bar"
      {...order.bind}
      onContextMenu={(e) => {
        e.preventDefault()
        show(true)
      }}
    >
      <button
        className="project-head"
        aria-expanded={selected === undefined && !empty ? !hidden : undefined}
        aria-pressed={selected}
        onClick={
          block.catalog && !items.length && selected === undefined
            ? () => open({ type: 'workers' })
            : empty
              ? () => create(block)
              : toggle
        }
        title={empty ? tr('新建会话 · ') + (path || title) : path || title}
      >
        <span className="folder-glyph">
          <Folder />
          {selected === undefined && !empty && (hidden ? <ChevronRight /> : <ChevronDown />)}
        </span>
        <span>{title}</span>
        {hint && <small>{hint}</small>}
        {hidden && !!actionable && (
          <em>
            {actionable} {tr('待处理')}
          </em>
        )}
      </button>
      <button
        className="side-icon"
        ref={options}
        title={tr('项目操作')}
        aria-label={tr('项目操作 · ') + title}
        aria-expanded={menu}
        onClick={() => show(!menu)}
      >
        <Ellipsis size={16} />
      </button>
      {(start || block.peerStart) && (
        <button
          className="side-icon"
          title={tr('在「') + title + tr('」中新建会话')}
          aria-label={tr('新建会话 · ') + title}
          onClick={() => (block.peerStart ? open({ type: 'new', ...block.peerStart }) : create(block))}
        >
          <SquarePen size={15} />
        </button>
      )}
      {menu && options.current && (
        <QuickMenu anchor={options.current} close={() => show(false)}>
          {block.catalog && <button onClick={() => open({ type: 'workers' })}>{tr('查看设备')}</button>}
          {path && <small title={path}>{path}</small>}
          {start?.directory && start.device !== 'worker' && !data.demo && (
            <button aria-label={tr('查看原生历史 · ') + title} onClick={() => create(block, true)}>
              <History />
              {tr('查看原生历史')}
            </button>
          )}
          {path && (
            <button onClick={() => copy(path)}>
              <Copy />
              {start?.device === 'worker' ? tr('复制项目名称') : tr('复制项目路径')}
            </button>
          )}
          <MoveActions order={order} />
          {remove && (
            <>
              <hr />
              <button className="remove-project" onClick={remove}>
                <Trash2 />
                {tr('删除项目')}
              </button>
            </>
          )}
        </QuickMenu>
      )}
    </div>
  )
}
