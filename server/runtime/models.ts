import { execFile } from 'node:child_process'
import { modelPattern } from '../../shared.ts'
import type { RemoteCatalog, RemoteModel } from '../../shared.ts'
import { Problem } from '../hub.ts'
import { agentEnv } from './execute.ts'
import { inspectCodex } from './inspect-codex.ts'
import { obj, str } from './protocol.ts'
import type { Frame } from './protocol.ts'
import { credential } from './steps.ts'
import type { Target } from './history/types.ts'

// The CLI's stdout can include private account data and settings. Never log or cache raw frames.
function cli({ file, directory: cwd }: Target, args: string[], input = '', env = agentEnv(process.env)) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        cwd,
        env: { ...env, PWD: cwd },
        timeout: 15000,
        killSignal: 'SIGKILL',
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
      },
      (err, stdout) => (err ? reject(new Error('模型查询失败')) : resolve(stdout)),
    )
    child.stdin?.on('error', reject)
    child.stdin?.end(input)
  })
}
export function supportedEffort(agent: Target['agent'], value: string) {
  if (agent === 'claude') return /^(low|medium|high|xhigh|max)$/.test(value)
  return agent === 'codex' && /^(none|minimal|low|medium|high|xhigh|max|ultra|persistent)$/.test(value)
}
function efforts(agent: Target['agent'], levels: unknown) {
  if (!Array.isArray(levels)) return []
  return [
    ...new Set(
      levels.map((l) => str(l) || str(obj(l).reasoningEffort)).filter((l) => supportedEffort(agent, l)),
    ),
  ]
}
function valid(id: string) {
  return modelPattern.test(id) && !credential.test(id)
}
function title(value: unknown, id: string) {
  const text = str(value).trim()
  if (
    !text ||
    text === id ||
    text.length > 120 ||
    credential.test(text) ||
    /[\p{Cc}\p{Cf}]|:\/\//u.test(text)
  )
    return
  return text
}

// A checkout must not supply picker rows. Claude gives policy settings priority over user settings.
// When model restrictions are active, only the CLI can reliably evaluate family/alias rules.
function picker(settings: Frame) {
  if (!Array.isArray(settings.sources)) return {}
  const sources = settings.sources.map((v) => obj(v))
  const effective = obj(settings.effective)
  const restricted =
    Array.isArray(effective.availableModels) ||
    (Array.isArray(effective.deniedModels) && effective.deniedModels.length > 0)
  for (const source of ['policySettings', 'userSettings']) {
    const config = obj(sources.find((s) => s.source === source)?.settings)
    if (config.modelPicker === undefined) continue
    const { options, replaceBuiltInOptions } = obj(config.modelPicker)
    if (!Array.isArray(options)) break
    return { options: options.map(obj), replace: replaceBuiltInOptions === true, restricted }
  }
  return {}
}

export function claudeCatalog(data: string): RemoteCatalog {
  let initialized: Frame[] = [],
    listed: Frame[] = []
  let settings: Frame = {}
  for (const line of data.split('\n')) {
    if (!line.trim()) continue
    const row = obj(JSON.parse(line))
    const response = obj(row.response)
    if (row.type !== 'control_response' || response.subtype !== 'success') continue
    const payload = obj(response.response)
    if (response.request_id === 'settings') settings = payload
    if (!Array.isArray(payload.models)) continue
    if (response.request_id === 'models') initialized = payload.models.map(obj)
    if (response.request_id === 'list') listed = payload.models.map(obj)
  }
  const catalog: RemoteCatalog = { models: [] }
  const native = new Map<string, RemoteModel>()
  for (const m of listed.length ? listed : initialized) {
    const id = str(m.value)
    if (!valid(id)) continue
    const levels = efforts('claude', m.supportedEffortLevels)
    if (id === 'default') {
      catalog.defaultEfforts = levels
      continue
    }
    const alias = str(m.resolvedModel)
    const model: RemoteModel = { id, efforts: levels }
    if (alias !== id && valid(alias)) model.aliasFor = alias
    native.set(id, model)
  }
  // Some CLI versions return only the built-in aliases even with a populated /model picker.
  const { options, replace, restricted } = picker(settings)
  const configured = new Map<string, RemoteModel>()
  for (const row of options ?? []) {
    const id = str(row.model)
    if (!valid(id) || id === 'default' || configured.has(id) || (restricted && !native.has(id))) continue
    const model = { ...(native.get(id) ?? { id, efforts: [] }), configured: true }
    const label = title(row.label, id)
    if (label) model.label = label
    configured.set(id, model)
    native.delete(id)
  }
  catalog.models = [...configured.values(), ...(replace ? [] : native.values())]
  return catalog
}

export async function discoverClaude(
  target: Target,
  selected = '',
  isolation?: { args: string[]; env: NodeJS.ProcessEnv },
) {
  const requests: Frame[] = [{ request_id: 'models', request: { subtype: 'initialize', hooks: {} } }]
  if (!selected)
    requests.push(
      { request_id: 'list', request: { subtype: 'list_models' } },
      { request_id: 'settings', request: { subtype: 'get_settings' } },
    )
  const data = await cli(
    target,
    [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--no-session-persistence',
      '--tools',
      '',
      ...(isolation?.args ?? []),
      ...(selected ? ['--model', selected] : []),
    ],
    requests.map((r) => JSON.stringify({ type: 'control_request', ...r }) + '\n').join(''),
    isolation?.env,
  )
  return claudeCatalog(data)
}

export async function discoverModels(target: Target, selected = ''): Promise<RemoteCatalog> {
  if (target.agent === 'claude') return discoverClaude(target, selected)
  const catalog: RemoteCatalog = { models: [] }
  const seen = new Set<string>()
  function add(id: string, levels?: unknown, isDefault = false, hidden = false) {
    if (!valid(id) || seen.has(id)) return
    seen.add(id)
    const model: RemoteModel = { id, efforts: efforts(target.agent, levels) }
    if (isDefault) catalog.defaultEfforts = model.efforts
    if (hidden) model.hidden = true
    if (id !== 'default') catalog.models.push(model)
  }
  if (target.agent === 'codex') {
    await inspectCodex(target, async (call) => {
      let cursor: string | undefined
      const cursors = new Set<string>()
      do {
        const page = await call('model/list', { cursor, limit: 100, includeHidden: true })
        if (!Array.isArray(page.data)) throw Error('模型目录格式错误')
        for (const m of page.data.map(obj))
          add(str(m.model) || str(m.id), m.supportedReasoningEfforts, !!m.isDefault, m.hidden === true)
        cursor = str(page.nextCursor)
        if (cursors.has(cursor)) throw Error('模型目录分页重复')
        cursors.add(cursor)
      } while (cursor)
    })
    catalog.models.sort((a, b) => Number(!!a.hidden) - Number(!!b.hidden))
  } else {
    // Listing models must not create an empty ACP session in the user's native history.
    for (const id of (await cli(target, ['models'])).split('\n')) if (id.includes('/')) add(id.trim())
  }
  return catalog
}

export class ModelCatalogs {
  private items = new Map<string, { until: number; read: Promise<RemoteCatalog> }>()
  private async read(target: Target, selected = '') {
    const key = JSON.stringify([target.agent, target.directory, selected])
    let entry = this.items.get(key)
    if (!entry || entry.until <= Date.now()) {
      if (this.items.size >= 48) this.items.delete(this.items.keys().next().value!)
      entry = { until: Date.now() + 60000, read: discoverModels(target, selected) }
      this.items.set(key, entry)
    }
    return entry.read.catch(() => {
      if (this.items.get(key) === entry) this.items.delete(key)
      throw new Problem('无法读取本机模型目录，请检查 CLI 或输入模型 ID', 502)
    })
  }
  async get(target: Target, guard: () => void, selected = '') {
    const catalog = await this.read(target)
    guard()
    const current = selected && catalog.models.find((m) => m.id === selected)
    if (!current || !current.configured || current.efforts.length) return catalog
    // Only probe the selected picker ID. Never let --model change the shared list or default.
    const details = await this.read(target, selected).catch(() => undefined)
    guard()
    const info = details?.models.find((m) => m.id === selected)
    if (!info) return catalog
    return {
      ...catalog,
      models: catalog.models.map((m) => (m === current ? { ...m, efforts: info.efforts } : m)),
    }
  }
}
