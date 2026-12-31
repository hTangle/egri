import { tr } from './i18n.ts'
import { brand, agents, agentName, platformNames, remoteAgents } from '../shared.ts'
import type {
  Platform,
  RemoteIndex,
  RemoteMachine,
  RemoteSession,
  Session,
  RemoteAgent,
  Snapshot,
} from '../shared.ts'

export type Entry = {
  key: string
  title: string
  id: string
  remote: boolean
  catalog?: boolean
  awaitingAnswer?: boolean
  agent?: RemoteAgent
  pluginName?: string
  project: string
  device?: string
  directory?: string
  machine: string
  updated: number
  links: Platform[]
  archived: boolean
  state: 'idle' | 'pending' | 'running' | 'failed' | 'offline' | 'paused'
  queuedCount?: number
  queuePaused?: boolean
  keywords: string
}
export const filters = ['全部', '待处理', '咨询', '归档'] as const
export type Filter = (typeof filters)[number]
export function projectName(path: string) {
  return path.split(/[/\\]/).filter(Boolean).at(-1) || path || tr('未指定项目')
}
// Keep names, paths and protocol IDs intact. Localize only Egri's own placeholders.
export function machineName(m: RemoteMachine) {
  return m.id === 'local' && m.name === brand.name + ' · 本机' ? brand.name + ' · ' + tr('本机') : m.name
}

export function sessionTitle(s: Session | RemoteSession) {
  if (!('machine' in s)) return s.defaultTitle && s.title === '新会话' ? tr('新会话') : s.title
  if (s.machine !== 'local' || s.named || s.imported) return s.title
  const agent = agentName(s)
  if (s.title === '新会话 · ' + agent) return tr('新会话') + ' · ' + agent
  const id = s.id.slice(0, 8)
  return s.title === '未命名会话 · ' + id ? tr('未命名会话') + ' · ' + id : s.title
}

export function entries(data: Snapshot, index?: RemoteIndex): Entry[] {
  const local = data.sessions
    .filter((s) => !s.inbox)
    .map((s): Entry => ({
      key: 'local/' + s.id,
      id: s.id,
      remote: false,
      agent: s.agent,
      title: sessionTitle(s),
      project: s.bot ? tr('智能体会话') : s.project || tr('未指定项目'),
      machine: s.agent ? data.worker : '',
      device: s.agent ? 'worker' : undefined,
      directory: s.agent ? s.project : undefined,
      updated: s.updated,
      links: s.links.map((l) => l.platform),
      archived: !!s.archived,
      state: s.status === 'waiting' ? 'running' : s.status,
      keywords: s.agent
        ? [agents[s.agent], s.settings?.model, s.branch].join(' ')
        : data.bots.find((b) => b.id === s.bot)?.name || tr('智能体'),
    }))
  const machines = new Map(index?.machines.map((m) => [m.id, machineName(m)]))
  const remote =
    (data.runtime || data.bridge ? index?.sessions : undefined)?.map((s): Entry => ({
      key: 'remote/' + s.id,
      id: s.id,
      remote: true,
      awaitingAnswer: s.awaitingAnswer,
      agent: s.agent,
      title: sessionTitle(s),
      project: projectName(s.directory),
      device: s.machine,
      directory: s.directory,
      queuedCount: s.queuedCount,
      queuePaused: s.queuePaused,
      machine: machines.get(s.machine) ?? s.machine,
      updated: s.updated,
      links: s.links,
      archived: !!s.archived,
      state: !s.active
        ? s.imported
          ? 'paused'
          : 'offline'
        : s.pending
          ? 'pending'
          : s.thinking
            ? 'running'
            : 'idle',
      pluginName: s.plugin?.name,
      keywords: [agentName(s), s.directory, s.model, s.nativeId].join(' '),
    })) ?? []
  const catalog: Entry[] = []
  if (data.runtime)
    for (const peer of index?.peers?.devices ?? []) {
      for (const s of peer.sessions) {
        const project = peer.projects.find((p) => p.id === s.project)
        if (!project || !peer.allowed.includes(s.project) || !peer.visible.includes(s.project)) continue
        const device = 'peer:' + peer.id
        const id = device + ':' + s.id
        catalog.push({
          id,
          key: 'remote/' + id,
          title: s.title,
          device,
          machine: peer.name,
          remote: true,
          catalog: true,
          project: project.name,
          directory: project.id,
          agent: s.agent,
          updated: s.updated,
          archived: s.archived,
          links: [],
          awaitingAnswer: s.awaitingAnswer,
          keywords: remoteAgents[s.agent] ?? s.agent,
          state: peer.online ? s.state : 'offline',
        })
      }
    }
  return [...local, ...remote, ...catalog].sort((a, b) => b.updated - a.updated)
}

export function needsAction(e: Entry) {
  return !e.archived && (e.state === 'pending' || e.state === 'failed' || !!e.queuePaused)
}
export function projectKey(e: Pick<Entry, 'device' | 'directory'>) {
  return e.directory === undefined ? 'bots' : JSON.stringify([e.device, e.directory])
}

export function groups(rows: Entry[], filter: Filter, query: string) {
  const q = query.trim().toLowerCase()
  const grouped = new Map<string, Entry[]>()
  for (const e of rows) {
    if (filter === '归档' ? !e.archived : e.archived && (!q || filter !== '全部')) continue
    if (filter === '待处理' && !needsAction(e)) continue
    if (filter === '咨询' && e.agent) continue
    if (
      q &&
      ![
        e.title,
        e.project,
        e.id,
        e.agent,
        e.machine,
        e.keywords,
        ...e.links.map((p) => p + ' ' + tr(platformNames[p])),
      ]
        .join(' ')
        .toLowerCase()
        .includes(q)
    )
      continue
    const key = projectKey(e)
    if (!grouped.has(key)) grouped.set(key, [])
    grouped.get(key)!.push(e)
  }
  return [...grouped.entries()].sort(
    ([, a], [, b]) => Number(b.some(needsAction)) - Number(a.some(needsAction)),
  )
}

export type SidebarSection = {
  peerStart?: { device: string; directory: string }
  key: string
  catalog?: boolean
  title: string
  hint?: string
  path?: string
  items: Entry[]
  start?: { device?: string; directory?: string; agent?: RemoteAgent; bot?: boolean }
}
export type Layout = 'projects' | 'recent'
export type Preferences = { pins: string[]; collapsed: string[]; layout: Layout; projectOrder?: string[] }

// Reorder within a single section. Retain saved keys for projects that are temporarily offline.
export function moveBeforeOrAfter(order: string[], source: string, target: string, after: boolean) {
  if (source === target || !order.includes(source) || !order.includes(target)) return order
  const remaining = order.filter((key) => key !== source)
  remaining.splice(remaining.indexOf(target) + Number(after), 0, source)
  return remaining
}

export function sections(
  rows: Entry[],
  data: Snapshot,
  index: RemoteIndex | undefined,
  filter: Filter,
  query: string,
  prefs: Preferences,
  deviceFilter = '',
): SidebarSection[] {
  // Search, recents and filters must also find rows hidden by a fold or the five-row limit.
  const matches = groups(rows, filter, query)
  if (query.trim() || filter !== '全部') {
    const flat = matches.flatMap(([, items]) => items).sort((a, b) => b.updated - a.updated)
    return flat.length ? [{ key: 'flat', title: '', items: flat }] : []
  }
  const pinned = new Set(prefs.pins)
  const byId = new Map(rows.filter((r) => !r.archived).map((row) => [row.key, row]))
  const pins = prefs.pins.map((key) => byId.get(key)).filter((r): r is Entry => !!r)
  const result: SidebarSection[] = []
  if (pins.length) result.push({ key: 'pins', title: tr('置顶'), items: pins })
  const byProject = prefs.layout === 'projects'
  const lastAgent = new Map(matches.map(([key, items]) => [key, items[0].agent]))
  const projects = new Map<string, SidebarSection>()
  const available = new Map<string, { name: string; device: string; directory: string }>()
  function register(device: string, directory: string, name: string) {
    if (deviceFilter.startsWith('peer:')) return
    available.set(projectKey({ device, directory }), { device, directory, name })
  }
  if (data.runtime || data.bridge)
    for (const machine of index?.machines ?? []) {
      for (const directory of machine.roots) register(machine.id, directory, machineName(machine))
    }
  if (data.worker) for (const p of data.projects) register('worker', p.name, data.worker)
  for (const [key, all] of matches) {
    if (key === 'bots') continue
    const row = all[0]
    projects.set(key, {
      key,
      title: row.project,
      path: row.catalog ? undefined : row.directory,
      items: byProject ? all.filter((r) => !pinned.has(r.key)) : [],
    })
  }
  for (const [key, { device, directory }] of available) {
    const block = projects.get(key) ?? { key, title: projectName(directory), items: [], path: directory }
    block.start = {
      device,
      directory,
      agent: lastAgent.get(key),
    }
    projects.set(key, block)
  }
  const peers = data.runtime ? (index?.peers?.devices ?? []) : []
  for (const peer of peers) {
    const device = 'peer:' + peer.id
    if (deviceFilter && deviceFilter !== device) continue
    for (const p of peer.projects) {
      if (!peer.allowed.includes(p.id)) continue
      const key = projectKey({ device, directory: p.id })
      const suffix = peer.projects.some((other) => other !== p && other.name === p.name)
        ? ' · ' + p.id.slice(0, 6)
        : ''
      const status = !peer.online
        ? ' · ' + tr('离线')
        : !peer.visible.includes(p.id)
          ? ' · ' + tr('不可用')
          : ''
      projects.set(key, {
        key,
        title: p.name,
        catalog: true,
        hint: peer.name + suffix + status,
        peerStart: p.access === 'execute' && !status ? { device, directory: p.id } : undefined,
        items: projects.get(key)?.items ?? [],
      })
    }
  }
  // Folder positions are independent of activity, approvals and session arrival order.
  const order = new Set([
    ...(prefs.projectOrder ?? []),
    ...available.keys(),
    ...[...projects.keys()].sort(),
  ])
  const all = [...order].map((key) => projects.get(key)).filter((p): p is SidebarSection => !!p)
  for (const block of all) {
    const same = all.filter((p) => p.title === block.title)
    if (block.catalog) {
      result.push(block)
      continue
    }
    if (peers.length) block.hint = tr('中心')
    if (same.some((p) => p !== block && !p.catalog)) {
      const parts = block.path?.split(/[/\\]/).filter(Boolean) ?? []
      const machine = available.get(block.key)?.name || block.items[0]?.machine
      let depth = 2
      while (
        depth < parts.length &&
        same.some(
          (p) =>
            p !== block &&
            p.path !== block.path &&
            p.path?.split(/[/\\]/).filter(Boolean).slice(-depth).join('/') ===
              parts.slice(-depth).join('/'),
        )
      )
        depth++
      block.hint = same.some((p) => p !== block && p.path === block.path)
        ? machine
        : parts.slice(-depth, -1).join('/') || machine
    }
    result.push(block)
  }
  const recent = [...byId.values()].filter(
    (r) => !pinned.has(r.key) && (!byProject || projectKey(r) === 'bots'),
  )
  if (!deviceFilter.startsWith('peer:') || !byProject)
    result.push({
      key: byProject ? 'bots' : 'recent',
      title: tr('最近'),
      items: recent,
      start: byProject ? { bot: true } : undefined,
    })
  return result
}

export function shortList(items: Entry[], active: string, expanded: boolean) {
  return expanded
    ? items
    : items.filter(
        (item, i) => i < 5 || item.key === active || needsAction(item) || item.state === 'running',
      )
}
