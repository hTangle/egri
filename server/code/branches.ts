import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { z } from 'zod'
import type { SharedRepository, RepositoryBranch } from '../../shared.ts'
import { ensure, Problem } from '../hub.ts'
import { gitRead, gitRoot } from '../runtime/repository.ts'
import { credential } from '../runtime/steps.ts'

const run = promisify(execFile)
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const alias = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/
export const remoteSpec = z.strictObject({
  name: z.string().regex(alias),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
})
type Remote = z.infer<typeof remoteSpec>
const prefix = 'refs/heads/'

// Only this path uses the machine's configured Git credentials. Never pass
// message text, a client-supplied URL, or the parent process's API keys.
async function git(directory: string, args: string[], signal?: AbortSignal, objects?: string) {
  const { PATH, HOME, SSH_AUTH_SOCK, XDG_CONFIG_HOME } = process.env
  try {
    const { stdout } = await run(
      'git',
      [
        '--no-pager',
        '--no-replace-objects',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'fetch.writeCommitGraph=false',
        '-c',
        'fetch.pruneTags=false',
        '-c',
        'http.followRedirects=false',
        ...args,
      ],
      {
        cwd: directory,
        signal,
        timeout: 25000,
        maxBuffer: 8 * 1024 * 1024,
        env: {
          PATH,
          HOME,
          SSH_AUTH_SOCK,
          XDG_CONFIG_HOME,
          GIT_OBJECT_DIRECTORY: objects,
          LC_ALL: 'C',
          GIT_ALLOW_PROTOCOL: 'https:ssh:http',
          GIT_TERMINAL_PROMPT: '0',
          GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o StrictHostKeyChecking=yes',
          GIT_OPTIONAL_LOCKS: '0',
          GIT_NO_LAZY_FETCH: '1',
        },
      },
    )
    return stdout
  } catch {
    throw new Problem('读取 Git 远端失败，请检查分支、网络和本机读取凭据', 409)
  }
}

async function remoteIdentity(directory: string, name: string) {
  ensure(alias.test(name) && !credential.test(name), '远端名称无效')
  const url = (await git(directory, ['remote', 'get-url', name])).trim()
  ensure(
    !/[\s\x00-\x1f]/.test(url) &&
      /^(?:https:\/\/|ssh:\/\/|[\w.-]+@[\w.-]+:|http:\/\/127\.0\.0\.1:\d+\/)/.test(url),
    '请选择 SSH 或 HTTPS 远端',
    409,
  )
  return { name, fingerprint: createHash('sha256').update(url).digest('hex') }
}

function parseHeads(raw: string) {
  const entries: RepositoryBranch[] = []
  for (const line of raw.split('\n')) {
    const [commit, ref, target] = line.split('\t')
    if (!oid.test(commit) || !ref?.startsWith(prefix) || target) continue
    const name = ref.slice(prefix.length)
    if (name.length <= 256 && !credential.test(name) && !name.includes('\uFFFD'))
      entries.push({ name, commit })
  }
  return entries
}

async function localHeads(directory: string) {
  return parseHeads(
    await gitRead(directory, ['for-each-ref', '--format=%(objectname)%09%(refname)%09%(symref)', prefix]),
  )
}

export async function branchInfo(directory: string) {
  const [branches, current, names] = await Promise.all([
    localHeads(directory),
    gitRead(directory, ['symbolic-ref', '-q', 'HEAD']).catch(() => ''),
    gitRead(directory, ['remote']),
  ])
  const remotes: Remote[] = []
  for (const name of names.split('\n').filter(Boolean)) {
    const remote = await remoteIdentity(directory, name).catch(() => undefined)
    if (remote) remotes.push(remote)
  }
  return { branches, current: branches.find((b) => prefix + b.name === current.trim())?.name, remotes }
}

async function verifyRemote(directory: string, remote: Remote) {
  ensure(
    (await remoteIdentity(directory, remote.name)).fingerprint === remote.fingerprint,
    '远端地址已更换，请重新选择',
    409,
  )
}

export async function remoteHeads(
  directory: string,
  remote: Remote,
  branch?: string,
  signal?: AbortSignal,
) {
  await gitRoot(directory)
  await verifyRemote(directory, remote)
  const pattern = branch ? [prefix + branch] : []
  return parseHeads(
    await git(directory, ['ls-remote', '--refs', '--heads', remote.name, ...pattern], signal),
  )
}

// Older Git always writes FETCH_HEAD. Keep the refs and fetch metadata in
// a temporary bare repository, sharing only the project's Git object store.
async function fetchLegacy(directory: string, remote: Remote, branch: string, signal?: AbortSignal) {
  const objects = resolve(
    directory,
    (await gitRead(directory, ['rev-parse', '--git-path', 'objects'])).trim(),
  )
  const common = resolve(directory, (await gitRead(directory, ['rev-parse', '--git-common-dir'])).trim())
  const scratch = await mkdtemp(join(tmpdir(), 'egri-git-read-'))
  try {
    await git(scratch, ['init', '--bare', '--template=', '-q'], signal)
    await git(scratch, ['config', '--local', 'include.path', join(common, 'config')], signal)
    const options = ['-c', 'core.bare=true', '-c', 'gc.auto=0', '-c', 'core.hooksPath=/dev/null']
    const url = (await git(scratch, [...options, 'remote', 'get-url', remote.name], signal)).trim()
    ensure(
      createHash('sha256').update(url).digest('hex') === remote.fingerprint,
      '远端地址已更换，请重新选择',
      409,
    )
    await git(
      scratch,
      [
        ...options,
        'fetch',
        '--quiet',
        '--no-tags',
        '--no-prune',
        '--no-recurse-submodules',
        remote.name,
        prefix + branch,
      ],
      signal,
      objects,
    )
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

export async function snapshot(repo: SharedRepository, signal?: AbortSignal) {
  const { directory, branch, remote } = repo
  await gitRoot(directory)
  if (!branch) return repo
  // Validate before passing even a ref pattern to Git. Never resolve expressions,
  // tags, HEAD, the current checkout, or stale remote-tracking branches.
  await gitRead(directory, ['check-ref-format', prefix + branch])
  signal?.throwIfAborted()
  const heads = remote ? await remoteHeads(directory, remote, branch, signal) : await localHeads(directory)
  const head = heads.find((b) => b.name === branch)
  ensure(head, '选定分支不存在，请检查仓库授权', 409)
  const { commit } = head
  if (remote && !(await gitRead(directory, ['cat-file', '-t', commit]).catch(() => '')).trim()) {
    // Fetch objects only. An empty refmap prevents even origin/* updates.
    signal?.throwIfAborted()
    await verifyRemote(directory, remote)
    const version = (await gitRead(directory, ['--version'])).match(/git version (\d+)\.(\d+)/)
    if (version && Number(version[1]) === 2 && Number(version[2]) < 30) {
      await fetchLegacy(directory, remote, branch, signal)
    } else
      await git(
        directory,
        [
          'fetch',
          '--quiet',
          '--no-tags',
          '--no-prune',
          '--no-prune-tags',
          '--no-write-fetch-head',
          '--no-auto-maintenance',
          '--no-recurse-submodules',
          '--refmap=',
          remote.name,
          prefix + branch,
        ],
        signal,
      )
  }
  ensure(
    (await gitRead(directory, ['cat-file', '-t', commit])).trim() === 'commit',
    '分支提交不可用，请稍后重试',
    409,
  )
  return { ...repo, commit }
}
