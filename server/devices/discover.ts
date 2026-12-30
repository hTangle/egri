import { databasePath } from '../identity.ts'
import { DatabaseSync } from 'node:sqlite'
import { realpathSync, statSync, accessSync, constants } from 'node:fs'
import { join, basename, delimiter } from 'node:path'
import { deviceName, digest, safeTitle, type Summary, type Project } from './protocol.ts'

export type LocalProject = Project & { path: string }
export function installed() {
  return (['claude', 'codex', 'opencode'] as const).filter((name) =>
    (process.env.PATH || '').split(delimiter).some((dir) => {
      try {
        accessSync(join(dir, name), constants.X_OK)
        return true
      } catch {
        return false
      }
    }),
  )
}
export function projectIdentity(path: string, seed: string) {
  if (realpathSync(path) !== path) return
  const s = statSync(path, { bigint: true })
  if (s.isDirectory()) return digest(JSON.stringify([seed, path, String(s.dev), String(s.ino)]))
}
// Never instantiate Store or Runtime on the publisher. Both perform startup recovery.
export function discover(home: string, seed: string, selected?: LocalProject[], allowed: string[] = []) {
  const db = new DatabaseSync(databasePath(home), { readOnly: true })
  try {
    db.exec('BEGIN')
    const dirs = new Set([
      ...db
        .prepare('SELECT id FROM chosen_projects')
        .all()
        .map((r) => String(r.id)),
      home + '-playground',
    ])
    const projects: LocalProject[] = []
    const sessions: Summary[] = []
    const localIds = new Map<string, string>()
    for (const path of dirs) {
      if (selected && !selected.some((p) => p.path === path)) continue
      let id: string
      try {
        const identity = projectIdentity(path, seed)
        if (!identity) continue
        id = identity
      } catch {
        continue
      }
      if (selected && !selected.some((p) => p.path === path && p.id === id)) continue
      const name = deviceName.safeParse(basename(path))
      if (!name.success) continue
      projects.push({ id, path, name: name.data })
    }
    const visible = new Map(projects.filter((p) => allowed.includes(p.id)).map((p) => [p.path, p.id]))
    if (visible.size) {
      const rows = db
        .prepare(
          "SELECT id,json FROM runtime_sessions WHERE json_extract(json,'$.directory') IN (SELECT value FROM json_each(?)) AND json_extract(json,'$.machine')='local'",
        )
        .iterate(JSON.stringify([...visible.keys()]))
      for (const row of rows) {
        const s = JSON.parse(String(row.json))
        const id = visible.get(s.directory)
        if (!id || s.mrReview || s.dispatchTurn || !['claude', 'codex', 'opencode'].includes(s.agent))
          continue
        const waiting = s.pending || (s.thinking && (s.checkpoint?.questions || s.checkpoint?.approvals))
        const title = String(s.title || '未命名会话')
        const alias = digest(JSON.stringify([seed, id, row.id]))
        localIds.set(alias, String(row.id))
        sessions.push({
          id: alias,
          project: id,
          title: title.includes(s.directory) ? '未共享标题' : safeTitle(title),
          agent: s.agent,
          updated: s.updated,
          archived: !!s.archived,
          awaitingAnswer: (s.thinking && !!s.checkpoint?.questions) || undefined,
          state: !s.active ? 'paused' : waiting ? 'pending' : s.thinking ? 'running' : 'idle',
        })
        if (sessions.length > 5000) break
      }
    }
    return { projects, sessions, localIds }
  } finally {
    db.close()
  }
}
