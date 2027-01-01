import { environmentPlugin } from './integration-plugins.ts'
import type { AssistantLimits } from '../shared.ts'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { isIP } from 'node:net'
import { z } from 'zod'
import type { SkillAction } from './assistant-skill-control.ts'
import { nativeEnvironmentScript, runEnvironmentScript } from './environment-skill.ts'
import { localQuery, RemoteReadError, runQuery } from './assistant-query.ts'

// Authorize one explicit ID from this message only. Never use the model's
// context (history, quoted logs, screenshots, tool results) as an ID source.
export function environmentId(text: string) {
  // The site label is validated as a literal ASCII identifier by the plugin loader.
  const label = environmentPlugin?.label
  const site = label ? label + '\\s*(?:环境)?|' : ''
  const pattern = new RegExp(
    '(?:^|[^\\w])(?:' +
      site +
      'environment\\s*(?:id)?|环境\\s*(?:id|编号)?|env[_ -]?id)' +
      '\\s*(?:id)?\\s*(?:为|是|=|:|：)?\\s*[`"\']?([a-f0-9]{24})(?![\\w-])',
    'gi',
  )
  const lines = text.split(/\r?\n/)
  let fenced = false
  const ids = new Set<string>()
  for (const line of lines) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      fenced = !fenced
      continue
    }
    if (fenced || /^\s*>/.test(line)) continue
    for (const m of line.matchAll(pattern)) ids.add(m[1].toLowerCase())
  }
  return ids.size === 1 ? [...ids][0] : undefined
}

const name = z
  .string()
  .max(253)
  .regex(/^[a-z0-9][a-z0-9.-]*$/)
export const environmentInput = z.strictObject({
  query: z.enum(['status', 'services', 'pods', 'placement', 'nodes', 'events', 'logs', 'journal']),
  filter: name.optional(),
  selector: z
    .string()
    .max(320)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_./-]*=[a-zA-Z0-9][a-zA-Z0-9_.-]*$/)
    .optional(),
  namespace: name.optional(),
  pod: name.optional(),
  container: name.optional(),
  unit: z
    .string()
    .max(120)
    .regex(/^[a-zA-Z0-9][\w.@-]*$/)
    .optional(),
  lines: z.int().min(1).max(300).optional(),
  previous: z.boolean().optional(),
})

export function remoteQuery(args: unknown) {
  const a = environmentInput.parse(args)
  const n = a.lines ?? 80
  const get = 'kubectl --request-timeout=10s get '
  const scope = a.namespace ? ' -n ' + a.namespace : ' -A'
  if (a.filter && a.query !== 'pods') throw Error('filter only supported for pods')
  if (a.selector && a.query !== 'nodes') throw Error('selector only supported for nodes')
  switch (a.query) {
    case 'status':
      return 'uptime && df -h && free -h'
    case 'services':
      return 'systemctl list-units --type=service --no-pager --no-legend'
    case 'journal':
      if (!a.unit) throw Error('unit required')
      return 'journalctl --no-pager -n ' + n + ' -u ' + a.unit
    case 'pods': {
      const pods =
        get +
        'pods' +
        scope +
        " -o 'custom-columns=NS:.metadata.namespace,POD:.metadata.name,PHASE:.status.phase,NODE:.spec.nodeName,OWNER:.metadata.ownerReferences[*].name'"
      // Filter before transport. Preserve kubectl's exit status even without pipefail.
      return a.filter
        ? 'rows=$(' + pods + ') && printf \'%s\\n\' "$rows" | awk \'NR==1 || index($2,"' + a.filter + '")\''
        : pods
    }
    case 'placement': {
      if (!a.namespace || !a.pod) throw Error('namespace and pod required')
      // Only scheduling fields. Never send a manifest, container args, env or volumes.
      const fields = [
        'nodeName',
        'schedulerName',
        'nodeSelector',
        'affinity',
        'topologySpreadConstraints',
        'tolerations',
        'containers[*].resources.requests',
      ]
      const template = fields.map((f) => f + '={.spec.' + f + '}').join('{"\\n"}')
      return get + 'pod ' + a.pod + scope + " -o jsonpath='" + template + "'"
    }
    case 'nodes':
      return (
        get +
        'nodes' +
        (a.selector ? ' -l ' + a.selector : '') +
        ' -o custom-columns=NODE:.metadata.name,UNSCHEDULABLE:.spec.unschedulable,TAINTS:.spec.taints,CPU:.status.allocatable.cpu,MEMORY:.status.allocatable.memory'
      )
    case 'events':
      return (
        get +
        'events' +
        scope +
        (a.pod ? ' --field-selector=involvedObject.kind=Pod,involvedObject.name=' + a.pod : '')
      )
    case 'logs':
      if (!a.namespace || !a.pod) throw Error('namespace and pod required')
      return (
        'kubectl --request-timeout=10s logs -n ' +
        a.namespace +
        ' ' +
        a.pod +
        (a.container ? ' -c ' + a.container : '') +
        (a.previous ? ' --previous' : '') +
        ' --tail=' +
        n
      )
  }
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

export function sshArgs(id: string, response: unknown, args: unknown) {
  return connection(target(id, response), remoteQuery(args))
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
  if (!environmentPlugin) throw Error('No environment plugin')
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

export function environmentTool(
  id: string,
  signal: AbortSignal,
  check: () => void,
  root: string,
  transport?: { request: typeof fetch; run: typeof runQuery },
  limits?: AssistantLimits,
): SkillAction {
  let blocked: string | undefined
  const strict = transport ?? { request: fetch, run: runQuery }
  async function prepareStrict(command: string) {
    let data: z.infer<typeof machine>
    try {
      if (!environmentPlugin) throw Error('No environment plugin')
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
      blocked = '环境登记查询未取得唯一可校验的主机记录，未建立 SSH 连接。本轮无法核实远端状态。'
      return
    }
    check()
    try {
      await verifySkill(root, id, data, command, signal)
    } catch {
      check()
      blocked = '本机环境技能未通过只读执行校验，未连接远端。请管理员核对已安装的技能和隔离运行依赖。'
      return
    }
    const argv = connection(data, command)
    return () => strict.run('/usr/bin/ssh', argv, signal, undefined, 'local', limits)
  }
  return {
    schema: {
      name: 'environment_status',
      description:
        '查询本轮环境的实时只读证据。pods 用 filter 按名称片段查节点和归属，placement 查调度约束，nodes 查节点状态（selector 可填 key=value），events 可按 pod 查事件，logs 查容器日志。placement 和 logs 必填 namespace、pod。另有 status 主机概况、services、journal（需 unit）。不接受命令、环境 ID 或主机。',
      inputSchema: z.toJSONSchema(environmentInput, { target: 'draft-7' }),
    },
    async call(args) {
      check()
      if (blocked) return blocked
      let command: string
      try {
        command = remoteQuery(args)
      } catch {
        return '查询参数有误，未连接远端。请按工具定义修正，使用 pods 和 filter 先核对名称。'
      }
      let script: string | undefined
      try {
        if (!transport) script = nativeEnvironmentScript(root)
      } catch {
        blocked = '已授权的环境技能版本或文件权限发生变化，未执行。请管理员核对安装版本。'
        return blocked
      }
      const run = script
        ? () => runEnvironmentScript(script, root, id, command, signal, limits)
        : await prepareStrict(command)
      if (!run) return blocked!
      let retried = false
      for (;;) {
        check()
        try {
          return await run()
        } catch (error) {
          check()
          if (!(error instanceof RemoteReadError)) throw error
          if (error.retryConnection && !retried) {
            retried = true
            continue
          }
          if (!error.blocksHost) return error.message
          blocked =
            (retried ? '已重试一次，仍未成功。' : '') +
            error.message +
            '本轮无法再连接该主机，未取得本次远端结果。'
          return blocked
        }
      }
    },
  }
}
