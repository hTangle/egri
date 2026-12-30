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

// Never forward SSH diagnostics. They can include hostnames, login names and local paths.
export class RemoteReadError extends Error {
  retryConnection = false
  blocksHost = false
}

export function remoteFailure(code: number | null, stderr: string) {
  if (code === 255) {
    let message = 'SSH 连接未建立，无法确定具体原因。'
    let retryConnection = false
    if (/host key|host identification|offending .* key/i.test(stderr))
      message = 'SSH 主机身份未通过校验，请由管理员核实主机指纹。'
    else if (/permission denied|authentication failed|too many authentication failures/i.test(stderr))
      message = 'SSH 身份认证未通过，请管理员检查运行工作台的服务器账号登录状态和目标机授权。'
    else if (/could not resolve hostname|name or service not known/i.test(stderr))
      message = '工作台服务器无法解析目标主机名，请检查服务器的域名解析。'
    else if (/connection refused/i.test(stderr))
      message = '目标拒绝 SSH 连接，请核对环境登记的端口和 SSH 服务状态。'
    else if (/network is unreachable|no route to host/i.test(stderr))
      message = '工作台服务器没有到目标主机的可用网络路径。'
    else if (
      /timed out during (?:banner exchange|key exchange)|connection timed out during identification/i.test(
        stderr,
      )
    ) {
      message = '已发起连接，但等待 SSH 握手超时，尚未验证账号。请检查连接路径和 SSH 服务。'
      retryConnection = true
    } else if (
      /(?:kex_exchange_identification|ssh_exchange_identification):.*(?:reset|closed)/i.test(stderr)
    ) {
      message = '对端在 SSH 握手时断开连接，尚未验证账号。请检查代理或 SSH 服务的接入限制。'
      retryConnection = true
    } else if (/connection timed out/i.test(stderr)) {
      message = '从工作台服务器连接目标 SSH 端口超时，未进入账号认证。请核对网络路径和入站访问规则。'
      retryConnection = true
    }
    return Object.assign(new RemoteReadError(message), { blocksHost: true, retryConnection })
  }
  if (/forbidden|unauthorized|you must be logged in/i.test(stderr))
    return new RemoteReadError('已连接主机，但集群未授权该查询。可继续核对其他已获授权的状态。')
  if (/notfound|not found in namespace/i.test(stderr))
    return new RemoteReadError('已连接主机，未找到指定对象。请先核对实际名称和命名空间。')
  if (/kubectl: (?:command )?not found/i.test(stderr))
    return new RemoteReadError('已连接主机，但未找到集群查询工具。')
  return new RemoteReadError('远端查询未成功，尚无该项证据。请核对查询范围。')
}

export function runQuery(
  bin: string,
  args: string[],
  signal: AbortSignal,
  cwd = '/',
  kind: 'local' | 'git' | 'environment' = 'local',
  limits?: AssistantLimits,
) {
  const gitOutput = kind === 'git'
  const environment = kind === 'environment'
  signal.throwIfAborted()
  return new Promise<string>((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd,
      env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8' },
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
    const timer = setTimeout(
      () => stop('timeout'),
      environment ? 42000 : bin === '/usr/bin/ssh' ? 35000 : (limits?.bashSeconds ?? 18) * 1000,
    )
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
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      if (signal.aborted) return reject(signal.reason)
      if (gitOutput)
        return stopped || code !== 0 ? reject(Error('Git 读取失败或超过安全上限')) : resolve(stdout)
      if (stopped === 'size') return resolve('查询结果过长，请缩小范围。')
      if (stopped) return resolve('等待查询结果超时，未取得完整结果。')
      if (environment && !stderr.includes('EGRI_ENV_SSH_READY')) {
        return reject(
          Object.assign(new RemoteReadError('环境技能未取得唯一且有效的部署节点，尚未连接目标。'), {
            blocksHost: true,
          }),
        )
      }
      if ((environment || bin === '/usr/bin/ssh') && code !== 0) return reject(remoteFailure(code, stderr))
      if (code !== 0) return resolve('只读查询失败（退出码 ' + code + '），请核对权限和查询参数。')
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

// Keep the model's shell away from the CLI credentials, network, host sockets
// and writable filesystem. Never retry an unavailable sandbox on the host.
export function localQuery(
  command: string,
  roots: string[],
  signal: AbortSignal,
  cwd: string,
  args: string[] = [],
  gitOutput = false,
  limits?: AssistantLimits,
) {
  const shell = ['/bin/bash', '--noprofile', '--norc', '-c', command, 'bash', ...args]
  if (process.platform === 'linux') {
    const bwrap = sandboxProgram()
    if (!bwrap) throw Error('bwrap unavailable')
    return runQuery(
      bwrap,
      [
        '--unshare-all',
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
      '(allow file-write-data (literal "/dev/null"))',
      '(allow file-read* (subpath "/System") (subpath "/usr") (subpath "/bin") (subpath "/sbin") (literal "/dev/null") (literal "/")',
      '(literal "/Library/Developer/CommandLineTools/usr/bin/git") (literal "/Applications/Xcode.app/Contents/Developer/usr/bin/git")',
      ...roots.map((_, i) => '(subpath (param "ROOT' + i + '"))'),
      ')',
      '(deny file-read* (regex #"/(\\.env(\\.|$)|\\.ssh/|\\.aws/|\\.git/config$|\\.netrc$|\\.npmrc$|id_rsa$|id_ed25519$|(auth|credentials)\\.json$|.*\\.(pem|key)$)"))',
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
