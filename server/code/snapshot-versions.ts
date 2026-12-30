import type { SharedRepository } from '../../shared.ts'
import { gitRead, gitRoot } from '../runtime/repository.ts'

// Only local tracking refs. A pinned grant never fetches or follows a moving ref.
export async function localVersions(directory: string) {
  await gitRoot(directory)
  const refs = await gitRead(directory, [
    'for-each-ref',
    '--format=%(objectname) %(refname)',
    'refs/remotes',
  ])
  return refs.split('\n').flatMap((row) => {
    const m = /^([0-9a-f]{40}|[0-9a-f]{64}) refs\/remotes\/([\w.-]+\/v?\d+\.\d+\.\d+)$/.exec(row)
    return m ? [{ name: m[2], commit: m[1] }] : []
  })
}

const version = /(?:^|[^\w.])v?(\d+\.\d+\.\d+)(?![\w.-])/i
const project = /\b[a-z][\w]*(-[\w]+)+\b/i
export function requestedVersions(text: string) {
  return [...new Set(Array.from(text.matchAll(new RegExp(version, 'gi')), (m) => m[1]))]
}
// An explicit project and release must not fall through to an unrelated
// repository, a skill with the same name, or a guess based on chat history.
export function releaseRequest(text: string) {
  const match = requestedVersions(text)[0]
  if (!match) return
  const name = project.exec(text)?.[0]
  if (!name) return
  return { name: name.toLowerCase(), version: match }
}

export function matchesRelease(repo: SharedRepository, release: string) {
  const label = (repo.pinnedFrom ?? repo.branch)?.split('/').at(-1)
  return label === release || label === 'v' + release
}

// A named branch constrains the existing grant. Never treat it as a ref to fetch.
export function requestedBranches(text: string) {
  const names = new Set<string>()
  // Prefer an explicit value after the label so "billing 分支 feature/rate" is unambiguous.
  const prefix =
    /(?:分支(?:名)?(?:(?:为|是)[：:\s]*|[：:\s]+)|\bbranch(?:\s*[:=]\s*|\s+))[\x60"']?([a-z0-9_][a-z0-9_./-]*)/gi
  const suffix = /(?<![a-z0-9_./-])[\x60"']?([a-z0-9_][a-z0-9_./-]*)[\x60"']?\s*分支(?!名|为|是|[：:])/gi
  const rest = text.replace(prefix, (_, value: string) => {
    names.add(value)
    return ' '
  })
  for (const m of rest.matchAll(suffix)) names.add(m[1])
  return [...names]
}

export function matchesBranch(repo: SharedRepository, branch: string) {
  if (repo.branch)
    return repo.branch === branch || (!!repo.remote && repo.remote.name + '/' + repo.branch === branch)
  return repo.pinnedFrom === branch || repo.pinnedFrom?.split('/').slice(1).join('/') === branch
}
