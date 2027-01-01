// Compatibility for existing registry plugins only. A skill transport must never
// fall back to a directory lookup or a connection made by the workbench.
import { environmentPlugin } from './integration-plugins.ts'
import type { AssistantLimits } from '../shared.ts'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { isIP } from 'node:net'
import { z } from 'zod'
import { localQuery, runQuery, RemoteReadError, queryFailure } from './assistant-query.ts'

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
  return queryFailure(stderr)
}

function legacyResult(code: number | null, stdout: string, stderr: string) {
  if (code !== 0) throw remoteFailure(code, stderr)
  return stdout
}

const machine = z.object({
  env_id: z.string().optional(),
  deploy_machine: z
    .string()
    .refine((v) => isIP(v) > 0 || (v.length <= 253 && /^[a-z0-9][a-z0-9.-]*$/i.test(v))),
  shell_user: z.string().regex(/^[a-z_][a-z0-9_-]{0,62}$/i),
  ssh_port: z
    .union([z.string().regex(/^\d+$/), z.number()])
    .pipe(z.coerce.number<string | number>().int().min(1).max(65535)),
})

function target(id: string, response: unknown) {
  const data = z
    .object({
      code: z.union([z.literal(0), z.literal('0')]),
      count: z.union([z.literal(1), z.literal('1')]),
      data: z.tuple([machine]),
    })
    .parse(response).data[0]
  if (data.env_id !== undefined && data.env_id.toLowerCase() !== id) throw Error('wrong env')
  return data
}

export function sshArgs(id: string, response: unknown, command: string) {
  return connection(target(id, response), command)
}
function connection(data: z.infer<typeof machine>, command: string) {
  return [
    '-F',
    '/dev/null',
    '-T',
    '-n',
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=15',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'UpdateHostKeys=no',
    '-o',
    'ClearAllForwardings=yes',
    '-o',
    'ForwardAgent=no',
    '-o',
    'GSSAPIAuthentication=yes',
    '-o',
    'GSSAPIDelegateCredentials=no',
    '-p',
    String(data.ssh_port),
    '-l',
    data.shell_user,
    '--',
    data.deploy_machine,
    command,
  ]
}

// Run the installed script in the same offline sandbox as other skills. Supply
// only the validated connection fields. Intercept its SSH call to verify the
// proposed destination and query; no script-supplied options reach real SSH.
const prepare = `
record=$1
expected=$2
curl() { printf '%s\\n' "$record"; }
ssh() {
  while [ "$1" = "-o" ]; do shift 2; done
  [ "$#" = 4 ] && [ "$1" = "-p" ] || return 1
  case "$4" in
    "$expected"|*" && $expected") printf '\\nEGRI_TARGET %s %s\\n' "$2" "$3";;
    *) return 1;;
  esac
}
source "$3" "$4" "$expected"
`
async function verifySkill(
  root: string,
  id: string,
  data: z.infer<typeof machine>,
  command: string,
  signal: AbortSignal,
) {
  if (environmentPlugin?.transport !== 'legacy' || !environmentPlugin.resolveTarget)
    throw Error('No registry plugin')
  const script = join(root, 'scripts', environmentPlugin.script)
  if (realpathSync(script) !== script) throw Error('skill changed')
  const record = JSON.stringify({ code: 0, count: 1, data: [data] })
  const output = await localQuery(prepare, [root], signal, root, [record, command, script, id])
  if (
    !output
      .trimEnd()
      .endsWith('\nEGRI_TARGET ' + data.ssh_port + ' ' + data.shell_user + '@' + data.deploy_machine)
  )
    throw Error('unexpected skill result')
}

export type LegacyTransport = { request: typeof fetch; run: typeof runQuery }
export async function prepareLegacy(
  id: string,
  root: string,
  command: string,
  signal: AbortSignal,
  check: () => void,
  limits?: AssistantLimits,
  transport?: LegacyTransport,
) {
  const strict = transport ?? { request: fetch, run: runQuery }
  let data: z.infer<typeof machine>
  try {
    if (environmentPlugin?.transport !== 'legacy' || !environmentPlugin.resolveTarget)
      throw Error('No registry plugin')
    data = target(
      id,
      await environmentPlugin.resolveTarget(
        id,
        AbortSignal.any([signal, AbortSignal.timeout(7000)]),
        strict.request,
      ),
    )
  } catch {
    check()
    return '环境登记查询未取得唯一可校验的主机记录，未建立 SSH 连接。本轮无法核实远端状态。'
  }
  check()
  try {
    await verifySkill(root, id, data, command, signal)
  } catch {
    check()
    return '本机环境技能未通过只读执行校验，未连接远端。请管理员核对已安装的技能和隔离运行依赖。'
  }
  const argv = connection(data, command)
  return () => strict.run('/usr/bin/ssh', argv, signal, undefined, { result: legacyResult }, limits)
}

// The installed script performs its own lookup, builds PATH and runs SSH using
// the owner's config and ProxyCommand. Discard its local banner. Only the remote
// command's stdout is returned. Never pass model-supplied shell or login options.
// For group queries validate the actual SSH arguments as well as the lookup.
// The adapter may prepend a literal PATH, never another shell operation.
export const groupConnectionGuard = `
readonly egri_id="$1" egri_query="$2"
egri_check_ssh() {
  [[ "$ENV_ID" == "$egri_id" ]] || return 1
  while [[ $# -ge 2 && "$1" == -o ]]; do
    case "$2" in
      StrictHostKeyChecking=yes|StrictHostKeyChecking=no|UserKnownHostsFile=/dev/null|LogLevel=ERROR) ;;
      *) return 1 ;;
    esac
    shift 2
  done
  [[ $# == 4 && "$1" == -p && "$2" == "$SSH_PORT" && "$3" == "$SHELL_USER@$DEPLOY_MACHINE" ]] || return 1
  [[ "$4" == "$egri_query" ]] && return 0
  [[ "$EXPORT_PATH" =~ ^export[[:space:]]PATH=/[a-zA-Z0-9_./:-]+$ && "$4" == "$EXPORT_PATH && $egri_query" ]]
}
`
const guard = (group: boolean) => `
${group ? groupConnectionGuard : ''}
exec 3>&1 1>/dev/null
curl() { /usr/bin/curl -q --max-time 7 --fail "$@"; }
ssh() {
  [[ "$SHELL_USER" =~ ^[a-zA-Z_][a-zA-Z0-9_-]{0,62}$ ]] || exit 78
  [[ "$DEPLOY_MACHINE" =~ ^[a-zA-Z0-9][a-zA-Z0-9.:-]{0,252}$ ]] || exit 78
  [[ "$SSH_PORT" =~ ^[0-9]{1,5}$ ]] && (( 10#$SSH_PORT >= 1 && 10#$SSH_PORT <= 65535 )) || exit 78
  printf '%s' "$RESPONSE" | /usr/bin/jq -e --arg id "$ENV_ID" --arg user "$SHELL_USER" --arg host "$DEPLOY_MACHINE" --arg port "$SSH_PORT" '
    (.code|tostring)=="0" and (.count|tostring)=="1" and (.data|length)==1 and
    (.data[0] | ((.env_id // $id)|ascii_downcase)==$id and .deploy_machine==$host and
      .shell_user==$user and (.ssh_port|tostring)==$port)' >/dev/null || exit 78
  ${group ? 'egri_check_ssh "$@" || exit 78' : ''}
  echo EGRI_ENV_SSH_READY >&2
  exec /usr/bin/ssh -n -T -o BatchMode=yes -o ConnectTimeout=15 -o UpdateHostKeys=no \\
    -o ClearAllForwardings=yes -o PermitLocalCommand=no -o ForwardAgent=no \\
    -o GSSAPIDelegateCredentials=no -o ControlPath=none "$@" >&3 3>&-
}
`

export function runLegacyScript(
  script: string,
  root: string,
  id: string,
  command: string,
  signal: AbortSignal,
  limits?: AssistantLimits,
  scope: 'owner' | 'group' = 'owner',
) {
  if (!/^[0-9a-f]{24}$/.test(id)) throw Error('invalid environment id')
  return runQuery(
    '/bin/bash',
    ['--noprofile', '--norc', '-c', guard(scope === 'group') + script, 'environment.sh', id, command],
    signal,
    root,
    {
      result(code, stdout, stderr) {
        if (!stderr.includes('EGRI_ENV_SSH_READY'))
          throw Object.assign(new RemoteReadError('环境技能未取得唯一且有效的部署节点，尚未连接目标。'), {
            blocksHost: true,
          })
        return legacyResult(code, stdout, stderr)
      },
    },
    limits,
  )
}
