import { defaults, levels, modelPattern, nativePermissions } from '../shared.ts'
import type { Agent, RemoteAgent, RemoteMachine, RemoteSession, Snapshot } from '../shared.ts'

// Keep compression choices separate so editing one never changes the next launch's permissions.
type Preference = 'launch' | 'compact'
function key(data: Snapshot, machine: string, preference: Preference) {
  return JSON.stringify([
    'egri.' + preference,
    data.demo ? 'demo' : data.runtime ? 'runtime' : 'hub',
    data.me.id,
    machine,
  ])
}

function recent(data: Snapshot, machine: string, preference: Preference = 'launch'): string[] {
  try {
    const ids = JSON.parse(localStorage.getItem(key(data, machine, preference)) ?? '[]')
    if (Array.isArray(ids)) return ids.filter((id) => typeof id === 'string')
  } catch {
    // Storage can be disabled in a private browser.
  }
  return []
}

export function rememberLaunch(
  data: Snapshot,
  machine: string,
  id: string,
  preference: Preference = 'launch',
) {
  try {
    const ids = recent(data, machine, preference).filter((item) => item !== id)
    localStorage.setItem(key(data, machine, preference), JSON.stringify([id, ...ids.slice(0, 99)]))
  } catch {
    // A storage error must never turn a successful launch into a retry.
  }
}

export function workerPreferences(data: Snapshot) {
  const visible = new Map(
    data.sessions
      .filter(
        (s) => s.agent && data.agents.includes(s.agent) && data.projects.some((p) => p.name === s.project),
      )
      .map((s) => [s.id, s]),
  )
  const saved = recent(data, 'worker').flatMap((id) => visible.get(id) ?? [])
  return {
    project: saved[0]?.project,
    agent(project?: string) {
      return (saved.find((s) => s.project === project) ?? saved[0])?.agent
    },
    settings(agent: Agent, project?: string) {
      const match = saved.find((s) => s.project === project && s.agent === agent)?.settings
      const last = match ?? saved.find((s) => s.agent === agent)?.settings
      if (!last) return defaults
      const { model, effort } = last
      return {
        ...defaults,
        model,
        mode: match?.mode ?? defaults.mode,
        effort: levels(data.models, agent, model).some((e) => e === effort) ? effort : defaults.effort,
      }
    },
  }
}

export function launchPreferences(data: Snapshot, machine: RemoteMachine, sessions: RemoteSession[]) {
  const visible = sessions.filter((s) => s.machine === machine.id && machine.roots.includes(s.directory))
  const byId = new Map(visible.map((s) => [s.id, s]))
  const saved = recent(data, machine.id).flatMap((id) => byId.get(id) ?? [])
  const compression = recent(data, machine.id, 'compact').flatMap((id) => byId.get(id) ?? [])
  // Before the first explicit choice, suggest the last model but never infer elevated access.
  const previous = visible.filter((s) => !s.imported && !s.archived).sort((a, b) => b.updated - a.updated)
  return {
    directory: saved[0]?.directory,
    agent(directory?: string) {
      return (saved.find((s) => s.directory === directory) ?? saved[0])?.agent
    },
    settings(agent?: RemoteAgent, directory?: string) {
      const same = saved.find((s) => s.directory === directory && s.agent === agent)
      const compactSource =
        data.runtime && agent === 'claude' && directory
          ? (compression.find((s) => s.directory === directory && s.agent === agent) ?? same)
          : undefined
      const compactModel = compactSource?.compactModel || ''
      const last =
        same ??
        saved.find((s) => s.agent === agent) ??
        previous.find((s) => s.directory === directory && s.agent === agent)
      const modes = agent && nativePermissions[agent]
      const model = last?.model || ''
      const valid = !model || (modelPattern.test(model) && !model.includes('://'))
      return {
        model: valid ? model : '',
        compactModel: modelPattern.test(compactModel) && !compactModel.includes('://') ? compactModel : '',
        effort: valid ? last?.effort || '' : '',
        permission: same && modes && Object.hasOwn(modes, same.permission) ? same.permission : 'default',
      }
    },
  }
}
