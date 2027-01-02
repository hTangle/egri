import { environmentPlugin } from './integration-plugins.ts'
import type { AssistantLimits } from '../shared.ts'
import { z } from 'zod'
import type { SkillAction } from './assistant-skill-control.ts'
import { nativeEnvironmentScript, runEnvironmentScript } from './environment-skill.ts'
import { prepareLegacy, type LegacyTransport } from './legacy-environment.ts'
import { RemoteReadError } from './assistant-query.ts'
import { commandTool } from './environment-command.ts'

export const diagnosticInstructions =
  '需要解释现场异常时，若结论取决于程序实现，主动结合已授权源码和实测交叉验证。自行判断哪些证据能区分不同解释，例如用脱敏后的报错原文定位调用方，核对实际触发条件，再按需实测关键假设。不要凭名称猜测调用关系，也不要把症状当根因。仅问现状或证据已充分时无需扩大查询。不要将日志原文、标识或敏感值传给其他工具。未核对部署版本时，区分仓库实现与现场已确认的事实。'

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
  includeDisk: z.boolean().optional(),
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
  if (a.includeDisk !== undefined && a.query !== 'status')
    throw Error('disk flag only supported for status')
  if (a.filter && a.query !== 'pods') throw Error('filter only supported for pods')
  if (a.selector && a.query !== 'nodes') throw Error('selector only supported for nodes')
  switch (a.query) {
    case 'status':
      return a.includeDisk === false ? 'uptime && free -h' : 'uptime && df -h && free -h'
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

export function environmentTool(
  id: string,
  signal: AbortSignal,
  check: () => void,
  root: string,
  transport?: LegacyTransport,
  limits?: AssistantLimits,
): SkillAction {
  if (environmentPlugin?.readOnly) {
    let initial: string | undefined
    try {
      initial = nativeEnvironmentScript(root)
    } catch {
      // A changed adapter must not prevent the assistant from answering
      // the rest of the question. The tool remains closed for this turn.
      initial = undefined
    }
    return commandTool({
      scope: 'owner',
      id,
      root,
      signal,
      limits,
      current() {
        check()
        if (!initial || nativeEnvironmentScript(root) !== initial) throw Error('environment changed')
        return initial
      },
    })
  }
  let blocked: string | undefined
  return {
    schema: {
      name: 'environment_status',
      description:
        '查询本轮环境的实时只读证据。pods 用 filter 按名称片段查节点和归属，placement 查调度约束，nodes 查节点状态（selector 可填 key=value），events 可按 pod 查事件，logs 查容器日志。placement 和 logs 必填 namespace、pod。另有 status 主机概况（仅查运行时间和内存时传 includeDisk=false）、services、journal（需 unit）。不接受命令、环境 ID 或主机。',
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
        if (!transport || environmentPlugin?.transport === 'skill') script = nativeEnvironmentScript(root)
      } catch {
        blocked = '已授权的环境技能版本或文件权限发生变化，未执行。请管理员核对安装版本。'
        return blocked
      }
      const run = script
        ? () => runEnvironmentScript(script, root, id, command, signal, limits)
        : await prepareLegacy(id, root, command, signal, check, limits, transport)
      if (typeof run === 'string') {
        blocked = run
        return blocked
      }
      let retried = false
      for (;;) {
        check()
        try {
          const result = await run()
          check()
          if (script && nativeEnvironmentScript(root) !== script) throw Error('environment changed')
          return result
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
            '本轮已停止该环境查询，未取得本次远端结果。'
          return blocked
        }
      }
    },
  }
}
