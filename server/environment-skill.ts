import { environmentPlugin } from './integration-plugins.ts'
import type { AssistantLimits } from '../shared.ts'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { runQuery } from './assistant-query.ts'

// Native execution is opt-in per Egri host and per reviewed script version.
// Hand the verified bytes to Bash: a concurrent skill update cannot replace them.
export function nativeEnvironmentScript(root: string, home = homedir()) {
  if (!environmentPlugin?.allowNative) return
  const pin = join(home, '.config', 'egri', environmentPlugin.skill + '.sha256')
  const info = lstatSync(pin, { throwIfNoEntry: false })
  if (!info) return
  if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077 || info.size > 128)
    throw Error('invalid environment skill approval')
  const file = join(root, 'scripts', environmentPlugin.script)
  const stat = lstatSync(file)
  if (!stat.isFile() || realpathSync(file) !== file || stat.size > 48000)
    throw Error('invalid environment script')
  const script = readFileSync(file)
  if (createHash('sha256').update(script).digest('hex') !== readFileSync(pin, 'utf8').trim())
    throw Error('environment skill changed')
  return script.toString()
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

export function runEnvironmentScript(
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
    'environment',
    limits,
  )
}
