import { tr } from './i18n.ts'
import { brand } from '../shared.ts'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  Check,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  ChevronsDownUp,
  ChevronsUpDown,
  Ellipsis,
  Folder,
  History,
  LoaderCircle,
  PanelLeftClose,
  Plus,
  Search,
  SquarePen,
  SquareTerminal,
  X,
} from 'lucide-react'
import { ProjectBar } from './ProjectBar.tsx'
import { useOrder } from './SidebarOrder.tsx'
import type { RemoteAgent } from '../shared.ts'
import { Logo, useUI } from './ui.tsx'
import { entries, sections, needsAction, filters, shortList, projectKey } from './sessions.ts'
import type { Filter, Entry, SidebarSection } from './sessions.ts'
import { usePreferences } from './sidebar-preferences.ts'
import { QuickMenu, SessionRow } from './SessionRow.tsx'
import { errorMessage } from './remote.ts'
import './sidebar.css'

export function AgentIcon({ agent, size = 18 }: { agent?: RemoteAgent; size?: number }) {
  return agent && agent !== 'claude' && agent !== 'codex' ? (
    <SquareTerminal size={size} />
  ) : (
    <Logo agent={agent} size={size} />
  )
}
type InboxProps = { active: string; left: boolean; hide: () => void; focus: number }
export function Inbox(props: InboxProps) {
  const { data } = useUI()
  const storage = ['egri.sidebar', data.demo ? 'demo' : data.runtime ? 'runtime' : 'hub', data.me.id].join(
    '.',
  )
  return <Sidebar key={storage} storage={storage} {...props} />
}

function Sidebar({ active, left, hide, focus, storage }: InboxProps & { storage: string }) {
  const { data, remote, select, selectRemote, open, notify, returnView } = useUI()
  const { prefs, save, toggle } = usePreferences(storage)
  const [showSearch, setShowSearch] = useState(false)
  const [query, search] = useState('')
  const [filter, change] = useState<Filter>('全部')
  const [scope, setScope] = useState<string>()
  const [expanded, expand] = useState<string[]>([])
  const [cursor, move] = useState(0)
  const [picking, pickFolder] = useState(false)
  const [menu, showMenu] = useState(false)
  const box = useRef<HTMLInputElement>(null)
  const options = useRef<HTMLButtonElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const [device, setDevice] = useState('')
  const peers = remote.index?.peers?.devices ?? []
  const selectedDevice =
    peers.length && (device === 'local' || peers.some((d) => 'peer:' + d.id === device)) ? device : ''
  const readOnly = selectedDevice.startsWith('peer:')
  const canStart = peers.some(
    (p) =>
      'peer:' + p.id === selectedDevice &&
      p.online &&
      p.projects.some((v) => v.access === 'execute' && p.visible.includes(v.id)),
  )
  const rows = entries(data, remote.index).filter(
    (row) => !selectedDevice || (row.catalog ? row.device === selectedDevice : !readOnly),
  )
  const list = sections(rows, data, remote.index, filter, query, prefs, selectedDevice)
  const current = rows.find((row) => row.key === active)
  const useCurrent =
    current?.agent &&
    !current.catalog &&
    current.directory &&
    (current.remote
      ? remote.index?.machines.some((m) => m.id === current.device && m.roots.includes(current.directory!))
      : data.projects.some((p) => p.name === current.directory))
  const count = rows.filter(needsAction).length
  const searching = !!query.trim()
  const flat = list[0]?.key === 'flat'
  const results = flat ? list[0].items : []
  const pins = list.find((b) => b.key === 'pins')
  const recent = list.find((b) => b.key === 'bots' || b.key === 'recent')
  const projects = list.filter((b) => b !== pins && b !== recent && b.key !== 'flat')
  const byProject = prefs.layout === 'projects'
  const removable = new Set(
    !readOnly && data.runtime && !data.demo
      ? remote.index?.machines.find((m) => m.id === 'local')?.removableProjects
      : undefined,
  )
  const scoped = byProject ? undefined : projects.find((block) => block.key === scope)
  const projectKeys = projects.map((b) => b.key)
  const orderProject = useOrder(projectKeys, prefs.projectOrder ?? [], (projectOrder) =>
    save({ projectOrder }),
  )
  const orderPin = useOrder(pins?.items.map((r) => r.key) ?? [], prefs.pins, (pins) => save({ pins }))
  const populated = projects.filter((p) => p.items.length)
  const collapsed = populated.every((p) => prefs.collapsed.includes(p.key))
  function foldProjects() {
    const keep = prefs.collapsed.filter((k) => !projectKeys.includes(k))
    save({ collapsed: collapsed ? keep : [...keep, ...projectKeys] })
  }
  const selected = results[Math.min(cursor, results.length - 1)]
  const picker =
    !readOnly && data.runtime && remote.index?.machines.find((m) => m.canPickProject || m.canEnterProject)
  useLayoutEffect(() => {
    if (focus) setShowSearch(true)
  }, [focus])
  useLayoutEffect(() => {
    if (showSearch) {
      box.current?.focus()
      box.current?.select()
    }
  }, [showSearch, focus, left])
  useEffect(() => {
    if (searching) scroller.current?.querySelector('[data-cursor]')?.scrollIntoView({ block: 'nearest' })
  }, [cursor, query, filter])
  useEffect(() => {
    if (
      left &&
      current &&
      scroller.current &&
      returnView?.active === active &&
      returnView.sidebar !== undefined
    ) {
      scroller.current.scrollTop = returnView.sidebar
      returnView.sidebar = undefined
      return
    }
    if (left && !searching)
      scroller.current?.querySelector('[data-active]')?.scrollIntoView({ block: 'nearest' })
  }, [active, left, current?.id, searching])
  function reset() {
    setScope(undefined)
    setShowSearch(false)
    change('全部')
    search('')
    move(0)
  }
  function pick(row: Entry) {
    if (searching) {
      reset()
      if (row.archived) change('归档')
      const key = prefs.pins.includes(row.key)
        ? 'pins'
        : prefs.layout === 'recent'
          ? 'recent'
          : projectKey(row)
      if (prefs.collapsed.includes(key)) toggle('collapsed', key)
      box.current?.blur()
    }
    if (row.remote) selectRemote(row.id)
    else select(row.id)
  }
  function create(section?: SidebarSection, history = false) {
    const start =
      section?.start ??
      (useCurrent
        ? { device: current.device, directory: current.directory, agent: current.agent }
        : undefined)
    reset()
    const key =
      prefs.layout === 'recent' ? 'recent' : (section?.key ?? (start ? projectKey(start) : undefined))
    if (key && prefs.collapsed.includes(key)) toggle('collapsed', key)
    open({ type: 'new', ...start, history })
  }
  async function addProject() {
    if (picking || !picker) return
    if (!picker.canPickProject) {
      reset()
      open({ type: 'new', device: picker.id, directory: '' })
      return
    }
    pickFolder(true)
    try {
      const { directory } = await remote.api.request<{ directory?: string }>('chooseProject')
      if (!directory) return
      remote.refresh()
      const key = projectKey({ device: picker.id, directory })
      save({ collapsed: prefs.collapsed.filter((k) => k !== key && k !== 'recent') })
      reset()
      open({ type: 'new', device: picker.id, directory })
    } catch (e) {
      notify(errorMessage(e))
    } finally {
      pickFolder(false)
    }
  }
  async function removeProject(block: SidebarSection) {
    const directory = block.start?.directory
    if (!directory || picking) return
    const affected =
      remote.index?.sessions.filter((s) => s.machine === 'local' && s.directory === directory) ?? []
    if (
      !window.confirm(
        tr('从工作台删除项目「') +
          block.title +
          '」？\n' +
          directory +
          tr('\n\n保留磁盘文件和 ') +
          affected.length +
          tr(' 个会话的历史，重新添加原目录后可恢复。独立分享链接仍然有效。'),
      )
    )
      return
    pickFolder(true)
    try {
      await remote.api.request('removeProject', { directory, confirm: true })
      if (scope === block.key) setScope(undefined)
      if (affected.some((s) => 'remote/' + s.id === active)) select('')
      remote.refresh()
      notify(tr('已从工作台移除项目，文件和会话历史已保留'))
    } catch (e) {
      notify(errorMessage(e))
    } finally {
      pickFolder(false)
    }
  }
  function rowButton(row: Entry, pinnedSection = false) {
    return (
      <SessionRow
        key={row.key}
        row={row}
        active={row.key === active}
        cursor={searching && row.key === selected?.key}
        select={() => pick(row)}
        pinned={prefs.pins.includes(row.key)}
        pin={() => toggle('pins', row.key)}
        flat={flat || !!(row.catalog && (pinnedSection || !byProject))}
        order={pinnedSection ? orderPin(row.key) : undefined}
      />
    )
  }
  function render(block: SidebarSection) {
    const { key, title } = block
    const items =
      block === recent && scoped ? block.items.filter((row) => projectKey(row) === scoped.key) : block.items
    const hidden = prefs.collapsed.includes(key)
    const more = expanded.includes(key)
    const preview = shortList(items, active, block === pins || key === 'recent')
    const omitted = items.length - preview.length
    const toggleBlock = () => toggle('collapsed', key)
    return (
      <section
        key={key}
        className={block === pins ? 'pinned' : block === recent ? 'recent' : 'project'}
        aria-label={title}
      >
        {block === pins || block === recent ? (
          <div className="side-tools">
            <button className="side-scope" aria-expanded={!hidden} onClick={toggleBlock}>
              {title}
              {hidden ? <ChevronRight /> : <ChevronDown />}
            </button>
            {block === recent && scoped && (
              <button
                className="clear-project"
                title={tr('查看所有项目的最近会话')}
                onClick={() => setScope(undefined)}
              >
                <span>{scoped.title}</span>
                <X size={12} />
              </button>
            )}
            {!readOnly && block === recent && (!scoped || scoped.start) && (
              <button
                className="side-icon"
                title={
                  byProject ? tr('新建智能体会话') : scoped ? tr('在所选项目中新建会话') : tr('开始新会话')
                }
                onClick={() => create(scoped || block)}
              >
                <SquarePen size={15} />
              </button>
            )}
          </div>
        ) : (
          <ProjectBar
            block={block}
            hidden={hidden}
            selected={byProject ? undefined : scope === key}
            toggle={
              byProject
                ? toggleBlock
                : () => {
                    setScope(scope === key ? undefined : key)
                    if (prefs.collapsed.includes('recent')) toggle('collapsed', 'recent')
                  }
            }
            create={create}
            remove={
              block.start?.device === 'local' && removable.has(block.start.directory ?? '')
                ? () => void removeProject(block)
                : undefined
            }
            order={orderProject(key)}
          />
        )}
        {!hidden && (
          <>
            {(more ? items : preview).map((row) => rowButton(row, block === pins))}
            {block === recent && !items.length && (
              <div className="no-sessions">
                {key === 'bots' && projects.length ? tr('暂无项目外会话') : tr('暂无会话')}
              </div>
            )}
            {omitted > 0 && (
              <button
                className="show-older"
                onClick={() => expand(more ? expanded.filter((x) => x !== key) : [...expanded, key])}
              >
                {more ? tr('收起') : tr('显示更多 · ') + omitted}
              </button>
            )}
          </>
        )}
      </section>
    )
  }
  if (!left) return null
  const grouped = !searching && filter === '全部'
  const showProjects = grouped && (!!projects.length || !!picker)
  return (
    <>
      <div className="shade nav-shade" onClick={hide} />
      <aside className="inbox" aria-label={tr('会话列表')}>
        <div className="side-start">
          <strong>{brand.name}</strong>
          <button
            className="side-icon"
            aria-expanded={showSearch}
            title={tr('搜索会话 (⌘ / Ctrl + K)')}
            aria-label={tr('搜索')}
            onClick={() => {
              setShowSearch(!showSearch)
              search('')
              move(0)
            }}
          >
            <Search size={16} />
          </button>
          <button className="side-icon" title={tr('收起会话列表')} onClick={hide}>
            <PanelLeftClose size={16} />
          </button>
        </div>
        {showSearch && (
          <div className="inbox-search">
            <Search size={17} />
            <input
              ref={box}
              aria-label={tr('搜索会话')}
              placeholder={tr('搜索会话、项目或 Agent')}
              value={query}
              onChange={(e) => {
                search(e.target.value)
                move(0)
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Escape') {
                  if (!query) setShowSearch(false)
                  e.stopPropagation()
                  search('')
                  move(0)
                }
                if (!searching || !results.length) return
                if (e.key === 'Enter' && selected) pick(selected)
                if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                  e.preventDefault()
                  move(
                    (Math.min(cursor, results.length - 1) +
                      results.length +
                      (e.key === 'ArrowDown' ? 1 : -1)) %
                      results.length,
                  )
                }
              }}
            />
            {query ? (
              <button
                title={tr('清空搜索')}
                onClick={() => {
                  search('')
                  move(0)
                  box.current?.focus()
                }}
              >
                <X size={14} />
              </button>
            ) : (
              <kbd>{/Mac/.test(navigator.platform) ? '⌘' : 'Ctrl'} K</kbd>
            )}
          </div>
        )}
        <div className="new-thread-bar start-action">
          {readOnly && canStart ? (
            <button
              className="new-thread"
              onClick={() =>
                open({ type: 'new', device: selectedDevice, directory: scoped?.peerStart?.directory })
              }
            >
              <SquarePen size={16} />
              {tr('新建会话')}
            </button>
          ) : readOnly ? (
            <button className="new-thread" onClick={() => open({ type: 'workers' })}>
              <SquareTerminal size={16} /> {tr('设备目录 · 只读')}
            </button>
          ) : (
            <button className="new-thread" onClick={() => create(scoped?.start ? scoped : undefined)}>
              <SquarePen size={16} />
              {tr('新建会话')}
            </button>
          )}
          {count > 0 && filter !== '待处理' && (
            <button
              className="attention"
              onClick={() => {
                change('待处理')
                move(0)
              }}
            >
              {count} {tr('待处理')}
            </button>
          )}
        </div>
        {!readOnly && data.runtime && data.me.id === 'admin' && (
          <div className="new-thread-bar">
            <button
              className="new-thread"
              onClick={() =>
                open({
                  type: 'schedules',
                  session: current?.remote && !current.catalog ? current.id : undefined,
                })
              }
            >
              <CalendarClock size={16} /> {tr('定时任务')}
            </button>
          </div>
        )}
        {!!peers.length && (
          <select
            className="device-selector"
            aria-label={tr('按设备筛选')}
            value={selectedDevice}
            onChange={(e) => {
              setDevice(e.target.value)
              setScope(undefined)
              move(0)
            }}
          >
            <option value="">{tr('全部设备')}</option>
            <option value="local">{tr('中心设备')}</option>
            {peers.map((p) => (
              <option key={p.id} value={'peer:' + p.id}>
                {p.name} · {p.online ? tr('在线') : tr('离线')}
              </option>
            ))}
          </select>
        )}
        <div className="project-list" ref={scroller}>
          {remote.error && (
            <button className="connection-error" onClick={remote.refresh} title={remote.error}>
              <CircleAlert size={15} />
              {tr('设备连接异常，点击重试')}
            </button>
          )}
          {pins && render(pins)}
          <div className="side-tools">
            <button
              className="side-scope"
              ref={options}
              aria-expanded={menu}
              aria-label={tr('筛选与排序')}
              title={tr('筛选与排序')}
              onClick={() => showMenu(!menu)}
            >
              {filter !== '全部'
                ? tr(filter)
                : searching
                  ? tr('搜索结果')
                  : showProjects
                    ? tr('项目')
                    : tr('会话')}
              <Ellipsis size={15} />
            </button>
            {menu && options.current && (
              <QuickMenu anchor={options.current} close={() => showMenu(false)}>
                {(['projects', 'recent'] as const).map((mode) => (
                  <button
                    key={mode}
                    onClick={() => {
                      reset()
                      save({ layout: mode })
                    }}
                  >
                    {mode === 'projects' ? <Folder /> : <History />}
                    {mode === 'projects' ? tr('按项目分组') : tr('按最近更新')}
                    {prefs.layout === mode && <Check />}
                  </button>
                ))}
                {byProject && !!populated.length && (
                  <button onClick={foldProjects}>
                    {collapsed ? <ChevronsUpDown /> : <ChevronsDownUp />}
                    {collapsed ? tr('展开所有项目') : tr('折叠所有项目')}
                  </button>
                )}
                <hr />
                {filters.map((f) => (
                  <button
                    key={f}
                    onClick={() => {
                      change(f)
                      move(0)
                    }}
                  >
                    {f === '全部' ? tr('全部会话') : f === '咨询' ? tr('智能体咨询') : tr(f)}
                    {filter === f && <Check />}
                  </button>
                ))}
              </QuickMenu>
            )}

            {!grouped ? (
              <button className="side-icon" title={tr('清除筛选')} onClick={reset}>
                <X size={15} />
              </button>
            ) : (
              picker && (
                <button
                  className="side-icon"
                  title={tr('添加项目')}
                  aria-label={tr('添加项目')}
                  disabled={picking}
                  onClick={addProject}
                >
                  {picking ? <LoaderCircle className="spin" size={16} /> : <Plus size={17} />}
                </button>
              )
            )}
          </div>
          {projects.map(render)}
          {showProjects && !projects.length && <div className="no-sessions">{tr('点 + 添加项目')}</div>}
          {recent && render(recent)}
          {results.map((row) => rowButton(row))}
          {!grouped && !results.length && (
            <div className="no-sessions">
              {searching
                ? tr('没有匹配的会话')
                : filter === '待处理'
                  ? tr('没有待处理的任务')
                  : tr('暂无会话')}
              <button className="link" onClick={reset}>
                {tr('查看全部会话')}
              </button>
            </div>
          )}
        </div>
      </aside>
    </>
  )
}
