import { watchTool } from './tool-progress.ts'
import type { AssistantLimits } from '../shared.ts'
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { credential } from './runtime/steps.ts'

// Non-paged skill descriptions keep their own size limit.
export const captureChars = 512_000
export function displayQuery(raw: string, limit = 24000) {
  const text = redactText(raw)
  if (text.length <= limit) return text
  const suffix = '…〔已截断，请缩小范围〕'
  return text.slice(0, limit - suffix.length).replace(/[\ud800-\udbff]$/, '') + suffix
}
export function sandboxProgram() {
  if (process.platform === 'darwin')
    return existsSync('/usr/bin/sandbox-exec') ? '/usr/bin/sandbox-exec' : undefined
  if (process.platform === 'linux')
    return ['/usr/bin/bwrap', '/usr/local/bin/bwrap', join(homedir(), '.local/bin/bwrap')].find((p) =>
      existsSync(p),
    )
}
export function redactText(raw: string) {
  const clean = raw.replace(/\x1b\[[\d;]*[A-Za-z]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
  if (/-----BEGIN [\w ]*PRIVATE KEY-----/.test(clean)) return '结果含私钥，已隐藏。'
  return clean
    .split('\n')
    .map((line) =>
      credential.test(line) ||
      /(?:^|[\s"'])\w*(?:token|password|secret|api_?key|access_?key)\w*["']?\s*[:=]/i.test(line)
        ? '[疑似凭据已隐藏]'
        : line,
    )
    .join('\n')
}

export class RemoteReadError extends Error {
  retryConnection = false
  blocksHost = false
}

// No raw diagnostics, server names or local paths may reach the assistant.
export function queryFailure(stderr: string) {
  if (/forbidden|unauthorized|you must be logged in/i.test(stderr))
    return new RemoteReadError('已连接主机，但集群未授权该查询。可继续核对其他已获授权的状态。')
  if (/notfound|not found in namespace/i.test(stderr))
    return new RemoteReadError('已连接主机，未找到指定对象。请先核对实际名称和命名空间。')
  if (/kubectl: (?:command )?not found/i.test(stderr))
    return new RemoteReadError('已连接主机，但未找到集群查询工具。')
  return new RemoteReadError('远端查询未成功，尚无该项证据。请核对查询范围。')
}

type QueryAdapter = {
  work?: string
  result(code: number | null, stdout: string, stderr: string): string
}

export function runQuery(
  bin: string,
  args: string[],
  signal: AbortSignal,
  cwd = '/',
  kind: 'local' | 'git' | QueryAdapter = 'local',
  limits?: AssistantLimits,
) {
  const gitOutput = kind === 'git'
  const adapter = typeof kind === 'object' ? kind : undefined
  signal.throwIfAborted()
  return new Promise<string>((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd,
      env: {
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
        LANG: 'en_US.UTF-8',
        ...(adapter?.work && { HOME: adapter.work, TMPDIR: adapter.work }),
      },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = '',
      stderr = ''
    let stopped: 'timeout' | 'size' | 'cancel' | undefined
    const stop = (reason: typeof stopped) => {
      if (stopped) return
      stopped = reason
      if (child.pid)
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          /* already closed */
        }
    }
    const cancel = () => stop('cancel')
    watchTool(child, () => stop('timeout'), limits?.bashSeconds)
    signal.addEventListener('abort', cancel, { once: true })
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (!stopped) stdout += chunk
      if (!stopped && stdout.length > (gitOutput ? 32 * 1024 * 1024 : limits ? captureChars : 64000))
        stop('size')
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(0, 4096)
    })
    child.on('error', reject)
    child.once('close', (code) => {
      signal.removeEventListener('abort', cancel)
      if (signal.aborted) return reject(signal.reason)
      if (gitOutput)
        return stopped || code !== 0 ? reject(Error('Git 读取失败或超过安全上限')) : resolve(stdout)
      if (adapter && stopped)
        return reject(
          new RemoteReadError(
            stopped === 'size' ? '查询结果过长，请缩小范围。' : '等待查询结果超时，未取得完整结果。',
          ),
        )
      if (stopped === 'size') return resolve('查询结果过长，请缩小范围。')
      if (stopped) return resolve('等待查询结果超时，未取得完整结果。')
      if (adapter) {
        try {
          stdout = adapter.result(code, stdout, stderr)
        } catch (error) {
          return reject(error)
        }
      } else if (code !== 0) return resolve('只读查询失败（退出码 ' + code + '），请核对权限和查询参数。')
      // Page only after masking the complete output, including cross-page secrets.
      resolve((limits ? redactText(stdout) : displayQuery(stdout)) || '查询成功，没有输出。')
    })
  })
}

// A bind mount exposes dotfiles too. Cover common top-level secret files
// and Git remotes in each project, even when the command uses a wildcard.
function mountOptions(roots: string[]) {
  const binds = roots.map((root) => ['--ro-bind', root, root]).flat()
  for (const root of roots) {
    const files = readdirSync(root).filter((name) =>
      /^(?:\.env(?:\..*)?|\.netrc|\.npmrc|credentials\.json|auth\.json|id_rsa|id_ed25519|.*\.(?:key|pem))$/i.test(
        name,
      ),
    )
    for (const name of [...files, '.git/config']) {
      const path = join(root, name)
      if (existsSync(path) && realpathSync(path) === path && statSync(path).isFile())
        binds.push('--ro-bind', '/dev/null', path)
    }
  }
  return binds
}

// Keep the model's shell away from the CLI credentials, host files
// and writable filesystem. Never retry an unavailable sandbox on the host.
export function localQuery(
  command: string,
  roots: string[],
  signal: AbortSignal,
  cwd: string,
  args: string[] = [],
  gitOutput = false,
  limits?: AssistantLimits,
  network = false,
) {
  const shell = ['/bin/bash', '--noprofile', '--norc', '-c', command, 'bash', ...args]
  if (process.platform === 'linux') {
    const bwrap = sandboxProgram()
    if (!bwrap) throw Error('bwrap unavailable')
    return runQuery(
      bwrap,
      [
        '--unshare-all',
        ...(network
          ? [
              '--share-net',
              // Some HTTP clients require a home even when no user files are mounted.
              '--setenv',
              'HOME',
              '/tmp',
              ...[
                '/etc/resolv.conf',
                '/etc/hosts',
                '/etc/nsswitch.conf',
                '/etc/ssl/certs',
                '/etc/pki/tls/certs',
              ]
                .filter((f) => existsSync(f))
                .flatMap((f) => ['--ro-bind', f, f]),
            ]
          : []),
        '--die-with-parent',
        '--new-session',
        '--cap-drop',
        'ALL',
        ...['/usr', '/bin', '/lib', '/lib64']
          .filter((p) => existsSync(p))
          .flatMap((p) => ['--ro-bind', p, p]),
        '--proc',
        '/proc',
        '--dev',
        '/dev',
        '--dir',
        '/tmp',
        ...mountOptions(roots),
        '--chdir',
        roots[0] ?? '/tmp',
        '--remount-ro',
        '/',
        '--',
        ...shell,
      ],
      signal,
      undefined,
      gitOutput ? 'git' : 'local',
      limits,
    )
  }
  if (process.platform === 'darwin') {
    const profile = [
      '(version 1)(deny default)(allow process-fork process-exec sysctl-read)',
      ...(network
        ? [
            '(allow network-outbound (remote tcp) (remote udp))',
            '(allow file-read-metadata (literal "/var") (literal "/etc"))',
            '(allow network-outbound (literal "/private/var/run/mDNSResponder"))',
            '(allow file-read* (subpath "/private/etc/ssl") (literal "/private/etc/resolv.conf"))',
            '(allow mach-lookup (global-name "com.apple.dnssd.service") (global-name "com.apple.mDNSResponder") (global-name "com.apple.trustd.agent") (global-name "com.apple.SystemConfiguration.configd"))',
          ]
        : []),
      '(allow file-write-data (literal "/dev/null"))',
      '(allow file-read* (subpath "/System") (subpath "/usr") (subpath "/bin") (subpath "/sbin") (literal "/dev/null") (literal "/")',
      '(literal "/Library/Developer/CommandLineTools/usr/bin/git") (literal "/Applications/Xcode.app/Contents/Developer/usr/bin/git")',
      ...roots.map((_, i) => '(subpath (param "ROOT' + i + '"))'),
      ')',
      '(deny file-read* (regex #"/(\\.env(\\.|$)|\\.ssh/|\\.aws/|\\.git/config$|\\.netrc$|\\.npmrc$|id_rsa$|id_ed25519$|(auth|credentials)\\.json$|.*\\.(pem|key)$)"))',
      ...(network ? ['(allow file-read* (literal "/private/etc/ssl/cert.pem"))'] : []),
    ].join(' ')
    return runQuery(
      '/usr/bin/sandbox-exec',
      [...roots.flatMap((root, i) => ['-D', 'ROOT' + i + '=' + root]), '-p', profile, ...shell],
      signal,
      roots[0] ?? cwd,
      gitOutput ? 'git' : 'local',
      limits,
    )
  }
  throw Error('no sandbox')
}
