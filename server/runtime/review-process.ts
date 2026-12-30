import { existsSync, realpathSync } from 'node:fs'
import { dirname, join, isAbsolute } from 'node:path'
import { homedir } from 'node:os'
import type { Prompt } from './protocol.ts'

// The projected repository has no Git data, links, credentials or writable
// project mounts. Keep native CLI state in the same disposable lease.
export function reviewProcess(file: string, args: string[], p: Prompt, env: NodeJS.ProcessEnv) {
  const cwd = p.directory
  const home = join(dirname(cwd), 'state')
  const isolated = {
    ...env,
    HOME: home,
    TMPDIR: '/tmp',
    XDG_DATA_HOME: join(home, 'data'),
    XDG_CACHE_HOME: join(home, 'cache'),
    XDG_STATE_HOME: join(home, 'state'),
    XDG_CONFIG_HOME: env.OPENCODE_CONFIG ? env.XDG_CONFIG_HOME : join(home, 'config'),
  }
  const output: NodeJS.ProcessEnv = { ...isolated }
  if (p.agent === 'codex') {
    for (const k of Object.keys(output))
      if (!/^(USER|HOME|LANG|LOGNAME|PATH|SHELL|TMPDIR|PWD|TZ|LC_\w+)$/.test(k)) delete output[k]
    output.CODEX_HOME = home
  }
  if (process.platform === 'darwin') {
    const profile = '(version 1)(allow default)(deny file-write* (subpath (param "PROJECT")))'
    return {
      file: '/usr/bin/sandbox-exec',
      args: ['-D', 'PROJECT=' + cwd, '-p', profile, file, ...args],
      env: p.agent === 'codex' && p.codexGateway ? output : env,
    }
  }
  const bwrap = ['/usr/bin/bwrap', '/usr/local/bin/bwrap', join(homedir(), '.local/bin/bwrap')].find(
    (path) => existsSync(path),
  )
  if (process.platform !== 'linux' || !bwrap) throw Error('missing review sandbox')
  const bin = realpathSync(
    isAbsolute(file)
      ? file
      : ((env.PATH ?? '')
          .split(':')
          .map((dir) => join(dir, file))
          .find((path) => existsSync(path)) ?? file),
  )
  const roots = [
    '/bin',
    '/usr',
    '/lib',
    '/lib64',
    '/etc/ssl',
    '/etc/hosts',
    '/etc/resolv.conf',
    '/etc/nsswitch.conf',
    '/etc/passwd',
    '/etc/localtime',
  ]
  if (!bin.startsWith('/usr/') && !bin.startsWith('/bin/')) {
    if (p.agent === 'codex' && bin.endsWith('/@openai/codex/bin/codex.js'))
      roots.push(dirname(dirname(dirname(bin))))
    else roots.push(bin)
  }
  output.PATH = '/usr/bin:/bin'
  const node = realpathSync(process.execPath)
  if (!node.startsWith('/usr/')) roots.push(node)
  output.PATH = dirname(node) + ':' + output.PATH
  // Codex starts its own read-only sandbox inside the projected workspace.
  // A user-local bwrap is not part of /usr. Expose just that executable.
  const localBubble = p.agent === 'codex' && !bwrap.startsWith('/usr/')
  if (localBubble) output.PATH = '/opt/egri/bin:' + output.PATH
  const catalog =
    env.OPENCODE_CONFIG && join(dirname(env.OPENCODE_CONFIG), 'cache', 'opencode', 'models.json')
  return {
    file: bwrap,
    args: [
      '--die-with-parent',
      '--unshare-all',
      '--share-net',
      '--new-session',
      '--cap-drop',
      'ALL',
      ...roots.filter((path) => existsSync(path)).flatMap((path) => ['--ro-bind', path, path]),
      ...(localBubble ? ['--ro-bind', realpathSync(bwrap), '/opt/egri/bin/bwrap'] : []),
      '--proc',
      '/proc',
      '--dev',
      '/dev',
      '--tmpfs',
      '/tmp',
      ...(env.OPENCODE_CONFIG ? ['--ro-bind', env.OPENCODE_CONFIG, env.OPENCODE_CONFIG] : []),
      '--dir',
      home,
      ...(catalog && existsSync(catalog)
        ? ['--ro-bind', catalog, join(isolated.XDG_CACHE_HOME, 'opencode', 'models.json')]
        : []),
      '--ro-bind',
      cwd,
      cwd,
      '--chdir',
      cwd,
      '--',
      bin,
      ...args,
    ],
    env: output,
  }
}
