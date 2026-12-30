import { modelPattern } from '../shared.ts'
import type { RemoteAgent, RemoteCatalog } from '../shared.ts'
import type { Transport } from './bridge.ts'

type Row = {
  id?: string
  modelId?: string
  value?: string
  isDefault?: boolean
  supportedReasoningEfforts?: string[]
  effortLevels?: string[]
}
type Catalog = { models?: Row[]; availableModels?: Row[]; currentModelId?: string }
type Variants = { variants?: Record<string, string[]> }
type Options = {
  currentModelId?: string
  targetModelId?: string
  options?: { value: string }[]
}

function clean(values?: string[]) {
  return [
    ...new Set(
      (values ?? []).filter((v) => typeof v === 'string' && v !== 'default' && /^[\w-]{1,32}$/.test(v)),
    ),
  ]
}

// Only forward selectable IDs and effort levels. The Hub has different wire formats per CLI.
export function normalizeModels(agent: RemoteAgent, data: Catalog, variants?: Variants): RemoteCatalog {
  const catalog: RemoteCatalog = { models: [] }
  const seen = new Set<string>()
  for (const row of data.availableModels ?? data.models ?? []) {
    const id = row?.id ?? (agent === 'claude' ? row?.value : row?.modelId)
    if (typeof id !== 'string' || !modelPattern.test(id) || seen.has(id)) continue
    seen.add(id)
    const efforts = clean(
      row.supportedReasoningEfforts ??
        row.effortLevels ??
        (Object.hasOwn(variants?.variants ?? {}, id) ? variants?.variants?.[id] : undefined),
    )
    if (agent === 'claude' && id === 'default') {
      catalog.defaultEfforts = efforts
      continue
    }
    if (row.isDefault || id === data.currentModelId) catalog.defaultEfforts = efforts
    catalog.models.push({ id, efforts })
  }
  return catalog
}

export async function machineModels(
  api: Transport,
  machine: string,
  agent: RemoteAgent,
  directory: string,
) {
  const cwd = ['opencode', 'grok', 'copilot', 'kimi'].includes(agent)
    ? '?cwd=' + encodeURIComponent(directory)
    : ''
  const root = 'machines/' + encodeURIComponent(machine) + '/' + agent
  const [data, variants] = await Promise.all([
    api(root + '-models' + cwd) as Promise<Catalog>,
    // An older runner can supply the catalog without the optional variant endpoint.
    agent === 'opencode'
      ? (api(root + '-model-variants' + cwd).catch(() => undefined) as Promise<Variants | undefined>)
      : undefined,
  ])
  return normalizeModels(agent, data, variants)
}

export async function sessionModels(
  api: Transport,
  root: string,
  agent: RemoteAgent,
  machine: string,
  model: string,
) {
  if (agent === 'claude' || agent === 'agy')
    return machine ? machineModels(api, machine, agent, '') : { models: [] }
  const [data, options] = await Promise.all([
    api(root + '/' + agent + '-models') as Promise<Catalog>,
    agent === 'opencode'
      ? (api(root + '/opencode-reasoning-effort-options').catch(() => undefined) as Promise<
          Options | undefined
        >)
      : undefined,
  ])
  const catalog = normalizeModels(agent, data)
  if (options?.options) {
    const target = model || options.targetModelId || data.currentModelId
    // OpenCode can still report the previous model just after a switch.
    if (options.currentModelId && target && options.currentModelId !== target) return catalog
    const efforts = clean(options.options.map((o) => o.value))
    const current = catalog.models.find((m) => m.id === target)
    if (current) current.efforts = efforts
    if (!model) catalog.defaultEfforts = efforts
  }
  return catalog
}
