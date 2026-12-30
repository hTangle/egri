import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { RepositoryInfo } from '../../shared.ts'
import { ensure, Problem } from '../hub.ts'
import type { Runtime } from '../runtime/manager.ts'
import { gitRead, gitRoot, visiblePath } from '../runtime/repository.ts'
import { branchInfo } from './branches.ts'
import { localVersions } from './snapshot-versions.ts'
import { tree } from './collection.ts'

// Do not let an in-flight request follow a directory replacement or symlink.
export function repositoryIdentity(directory: string) {
  if (realpathSync(directory) !== directory) throw Error('项目已变化')
  return [directory, join(directory, '.git')]
    .map((path) => {
      const entry = lstatSync(path, { bigint: true })
      if (entry.isSymbolicLink()) throw Error('项目已变化')
      return entry.dev + ':' + entry.ino
    })
    .join('/')
}

export function directRepository(path: string) {
  try {
    return (
      visiblePath(basename(path)) &&
      realpathSync(path) === path &&
      lstatSync(join(path, '.git')).isDirectory()
    )
  } catch {
    return false
  }
}

// A registered root can itself be a repository. Only roots may list children.
// Each child needs its own rule and never becomes a development root here.
export function checkSharedProject(runtime: Runtime, directory: string): 'root' | 'child' {
  try {
    runtime.checkProject(directory)
    return 'root'
  } catch {
    runtime.checkProject(dirname(directory))
    ensure(directRepository(directory), '请选择已登记的仓库或其直接子仓库', 403)
    return 'child'
  }
}

export async function childRepositories(directory: string) {
  return (await readdir(directory, { withFileTypes: true }))
    .filter((d) => d.isDirectory())
    .map((d) => join(directory, d.name))
    .filter(directRepository)
    .sort()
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
