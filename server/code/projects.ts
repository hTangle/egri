import { admissible } from '../assistant-content.ts'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { RepositoryInfo } from '../../shared.ts'
import { ensure, Problem } from '../hub.ts'
import type { Runtime } from '../runtime/manager.ts'
import { gitRead, gitRoot, directRepository, childRepositories } from '../runtime/repository.ts'
import { branchInfo } from './branches.ts'
import { localVersions } from './snapshot-versions.ts'
import { tree } from './collection.ts'

export { directRepository, childRepositories, repositoryIdentity } from '../runtime/repository.ts'

// A registered root can itself be a repository. Only roots may list children.
// Each child needs its own rule and never becomes a development root here.
export function checkSharedProject(runtime: Runtime, directory: string): 'root' | 'child' {
  ensure(admissible(directory), '此仓库不允许共享', 403)
  try {
    runtime.checkProject(directory)
    return 'root'
  } catch {
    runtime.checkProject(dirname(directory))
    ensure(directRepository(directory), '请选择已登记的仓库或其直接子仓库', 403)
    return 'child'
  }
}

export async function shareInfo(directory: string, scope: 'root' | 'child'): Promise<RepositoryInfo> {
  const children = scope === 'root' ? await childRepositories(directory) : []
  const container = { children, commit: '', files: 0, branches: [], remotes: [] }
  if (!existsSync(join(directory, '.git'))) return container
  try {
    await gitRoot(directory)
  } catch (error) {
    // A leftover .git directory in a workspace cannot invalidate independent repositories.
    if (!(error instanceof Problem) || error.statusCode !== 409 || !children.length) throw error
    return { ...container, rootUnavailable: true }
  }
  const options = await branchInfo(directory)
  const commit = (
    await gitRead(directory, ['rev-parse', '--verify', 'HEAD^{commit}']).catch(() => '')
  ).trim()
  const files = commit ? (await tree(directory, commit)).size : 0
  return {
    commit,
    files,
    ...options,
    snapshots: await localVersions(directory),
    children: children.length ? children : undefined,
  }
}
