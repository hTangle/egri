import { execFile } from 'node:child_process'
import { copyFile, lstat, mkdir, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { localQuery } from '../assistant-query.ts'
import { reviewPlugin } from '../integration-plugins.ts'
import type { ReviewPin } from '../code/merge-request.ts'

// A review never checks out a remote tree or runs repository hooks/filters.
// Credentials are available only to this fixed fetch, never to Git data queries.
export async function fetchReview(view: string, pin: ReviewPin, signal: AbortSignal) {
  const env: NodeJS.ProcessEnv = {
    PATH: '/usr/bin:/bin:/usr/local/bin',
    HOME: process.env.HOME,
    SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_SSH_COMMAND:
      'ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=8 -o ForwardAgent=no',
  }
  if (
    !reviewPlugin ||
    !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,99}(?:\/[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,99}){1,7}$/.test(pin.repo) ||
    ![pin.base, pin.head].every((v) => /^[0-9a-f]{40}$/.test(v))
  )
    throw Error('invalid pin')
  const run = promisify(execFile)
  const args = [
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'gc.auto=0',
    '-c',
    'protocol.allow=never',
    '-c',
    'protocol.ssh.allow=always',
  ]
  await mkdir(view)
  const options = { cwd: view, env, signal, timeout: 120000, maxBuffer: 1024 * 1024 }
  await run('git', [...args, 'init', '--bare', '--template=', '-q', '.'], options)
  await run(
    'git',
    [
      ...args,
      'fetch',
      '--quiet',
      '--no-tags',
      '--no-recurse-submodules',
      '--depth=32',
      'git@' + reviewPlugin.host + ':' + pin.repo + '.git',
      pin.base,
      pin.head,
    ],
    options,
  )
}

export async function localView(root: string, view: string) {
  await mkdir(view)
  const git = join(root, '.git')
  const head = await lstat(join(git, 'HEAD'))
  if (!head.isFile() || head.size > 4096) throw Error('invalid Git HEAD')
  await copyFile(join(git, 'HEAD'), join(view, 'HEAD'))
  const exclude = join(git, 'info', 'exclude')
  const ignored = await lstat(exclude).catch((error) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (ignored) {
    if (!ignored.isFile() || (await lstat(join(git, 'info'))).isSymbolicLink())
      throw Error('linked Git exclusions')
    await mkdir(join(view, 'info'))
    await symlink(exclude, join(view, 'info', 'exclude'))
  }
  for (const name of ['index', 'refs', 'packed-refs', 'objects', 'shallow']) {
    const source = join(git, name)
    const info = await lstat(source).catch(() => undefined)
    if (!info) continue
    if (info.isSymbolicLink()) throw Error('linked Git metadata')
    await symlink(source, join(view, name))
  }
}

// Only internal commands with positional arguments. Never use a user-supplied
// command, Git config, remote helper, external diff driver or a writable mount.
export function reader(view: string, root: string | undefined, signal: AbortSignal) {
  const roots = root ? [root, view] : [view]
  const prelude =
    (process.platform === 'darwin'
      ? 'export PATH=/Library/Developer/CommandLineTools/usr/bin:/Applications/Xcode.app/Contents/Developer/usr/bin:$PATH; '
      : '') +
    'set -eo pipefail; export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 GIT_OPTIONAL_LOCKS=0; ' +
    'view="$1"; shift; g(){ git --no-pager --no-replace-objects --literal-pathspecs --git-dir="$view" ' +
    (root ? '--work-tree=. ' : '') +
    '-c core.quotePath=false -c core.fsmonitor=false -c core.hooksPath=/dev/null "$@"; }; '
  const query = (cmd: string, args: string[]) =>
    localQuery(prelude + cmd, roots, signal, roots[0], [view, ...args], true)
  return {
    matches: (...args: string[]) => query('g grep "$@" || test "$?" = 1', args),
    git: (...args: string[]) => query('g "$@"', args),
    async objects(ids: string[]) {
      const content = Buffer.from(
        await query('printf \'%s\\n\' "$@" | g cat-file --batch | base64', ids),
        'base64',
      )
      let pos = 0
      return ids.map((id) => {
        const end = content.indexOf(10, pos)
        const [hash, type, n] = content.toString('ascii', pos, end).split(' ')
        if (end < pos || hash !== id || type !== 'blob' || !/^\d+$/.test(n)) throw Error('invalid object')
        pos = end + 1 + Number(n)
        if (content[pos] !== 10) throw Error('incomplete object')
        return content.subarray(end + 1, pos++)
      })
    },
  }
}
export type ReviewReader = Pick<ReturnType<typeof reader>, 'git' | 'objects'>
