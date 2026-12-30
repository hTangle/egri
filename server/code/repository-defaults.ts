import { accessSync, constants, lstatSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { SharedRepository } from '../../shared.ts'
import type { Runtime } from '../runtime/manager.ts'
import { gitRead, gitRoot } from '../runtime/repository.ts'
import { credential } from '../runtime/steps.ts'
import { checkSharedProject, childRepositories, directRepository } from './projects.ts'
import { localVersions } from './snapshot-versions.ts'

// Inherited entries only carry a name until selected. No remote or branch
// instructions from the workspace are turned into a network request here.
type Inherited = Pick<SharedRepository, 'directory' | 'name' | 'description'>
export type Choice = Inherited | SharedRepository

export function inheritedAvailable(runtime: Runtime, directory: string) {
  try {
    checkSharedProject(runtime, directory)
    if (!directRepository(directory)) return false
    const git = join(directory, '.git')
    for (const name of ['objects', 'refs']) {
      const path = join(git, name)
      if (!lstatSync(path).isDirectory()) return false
      accessSync(path, constants.R_OK | constants.X_OK)
    }
    const head = join(git, 'HEAD')
    accessSync(head, constants.R_OK)
    return lstatSync(head).isFile()
  } catch {
    return false
  }
}

export async function inheritedRepositories(runtime: Runtime, rules: SharedRepository[]) {
  // All overrides shadow the default, including invisible and temporarily
  // unavailable entries. Do not re-add a denied child via its registered parent.
  const overridden = new Set(rules.map((r) => r.directory))
  const names = new Set(rules.map((r) => r.name.toLowerCase()))
  const dirs = new Set<string>()
  for (const root of runtime.projectRoots()) {
    try {
      runtime.checkProject(root)
      dirs.add(root)
      for (const child of await childRepositories(root)) dirs.add(child)
    } catch {
      // A single offline project must not disable the other projects.
    }
  }
  const result: Inherited[] = []
  for (const directory of [...dirs].sort()) {
    if (overridden.has(directory) || !inheritedAvailable(runtime, directory)) continue
    const base = basename(directory)
      .replace(/[^\p{L}\p{N}_.-]/gu, '-')
      .replace(/^[.-]+/u, '')
      .slice(0, 60)
    if (!base || credential.test(base)) continue
    let name = base
    for (let n = 2; names.has(name.toLowerCase()); n++) name = base + '-' + n
    names.add(name.toLowerCase())
    result.push({ directory, name })
  }
  return result
}

export async function inheritedSnapshot(
  repo: Inherited,
  version?: string,
  branch?: string,
): Promise<SharedRepository | undefined> {
  const { directory } = repo
  await gitRoot(directory)
  const access = { ...repo, visible: true, members: [], groups: [] }
  if (version) {
    const matches = (await localVersions(directory)).filter((v) =>
      [version, 'v' + version].includes(v.name.split('/').at(-1)!),
    )
    if (new Set(matches.map((v) => v.commit)).size !== 1) return
    return { ...access, commit: matches[0].commit, pinnedFrom: matches[0].name }
  }
  if (branch) {
    const ref = (await gitRead(directory, ['symbolic-ref', '-q', 'HEAD'])).trim()
    if (ref !== 'refs/heads/' + branch) return
    const commit = (await gitRead(directory, ['rev-parse', '--verify', ref + '^{commit}'])).trim()
    return { ...access, commit, pinnedFrom: 'heads/' + branch }
  }
  const commit = (await gitRead(directory, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim()
  return { ...access, commit }
}
