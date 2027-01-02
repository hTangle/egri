import { z } from 'zod'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { credential } from './runtime/steps.ts'
import { hash } from './store.ts'
import { admissible, safeContent } from './assistant-content.ts'
import { environmentId, environmentInput, remoteQuery } from './assistant-environment.ts'
import { discoverSkills } from './assistant-skills.ts'
import { nativeEnvironmentScript, runEnvironmentScript } from './environment-skill.ts'
import { commandFingerprint, environmentPlugin } from './integration-plugins.ts'
import { commandTool } from './environment-command.ts'
import { checkDescription, checkInput, checkPod } from './environment-checks.ts'
import { RemoteReadError, displayQuery } from './assistant-query.ts'
import { hideLocalPaths } from './assistant-paths.ts'
import type { SkillAction } from './assistant-skill-control.ts'
import type { AssistantLimits } from '../shared.ts'

export type GroupEnvironment = { root: string; home: string; digest: string }

// Bind a distinct capability to the reviewed script. A previous grant to
// read Markdown, even from the same directory, never authorizes a query.
function pinned(home: string, root: string) {
  const p = environmentPlugin
  if (!p || !admissible(root, true, p.skill)) return
  try {
    const install = join(home, '.claude', 'skills', p.skill)
    if (realpathSync(install) !== root || realpathSync(join(root, 'SKILL.md')) !== join(root, 'SKILL.md'))
      return
    const script = nativeEnvironmentScript(root, home)
    if (!script) return
    return {
      script,
      digest: hash(
        JSON.stringify([
          p.transport === 'skill' ? 'group-environment-skill-v1' : 'group-environment-v1',
          p.skill,
          p.script,
          root,
          script,
          ...(p.readOnly ? ['command-policy-v1', commandFingerprint()] : []),
          ...(p.groupProbePaths ? [p.groupProbePaths] : []),
          ...(p.groupDiagnostics ? [p.groupDiagnostics] : []),
        ]),
      ),
    }
  } catch {
    return
  }
}

export async function groupEnvironment(home: string): Promise<GroupEnvironment | undefined> {
  if (!environmentPlugin) return
  const dirs = [join(home, '.claude', 'skills')]
  const { environmentSkill: root } = await discoverSkills(home, dirs, undefined, true)
  if (!root) return
  const approval = pinned(home, root)
  if (approval) return { home, root, digest: approval.digest }
}

// The group tool never accepts a host, ID, command, path or arbitrary resource.
// Log text, event messages and service descriptions remain on the target.
const summary =
  ' | awk \'{s=tolower($0);if(s~/fatal|panic/)f++;else if(s~/error|failed|exception/)e++;else if(s~/warn/)w++;if(s~/timeout|timed out/)t++;if(s~/out of memory|oomkill/)o++} END {printf "lines=%d fatal=%d error=%d warn=%d timeout=%d oom=%d\\n",NR,f,e,w,t,o}\''
export function groupRemoteQuery(raw: unknown) {
  const a = environmentInput.parse(raw)
  const standard = remoteQuery(a)
  switch (a.query) {
    case 'status':
      return 'uptime && free -h'
    case 'services':
      return "systemctl list-units --type=service --no-pager --no-legend --plain | awk '{print $1,$3,$4}'"
    case 'events':
      return (
        standard +
        (a.pod ? '' : ' --field-selector=involvedObject.kind=Pod') +
        ' -o custom-columns=NS:.metadata.namespace,TYPE:.type,REASON:.reason,OBJECT:.involvedObject.name,COUNT:.count'
      )
    case 'journal':
    case 'logs':
      return 'set -o pipefail && ' + standard + summary
    case 'placement':
    case 'nodes':
    case 'pods':
      return standard
  }
}

// A reviewed adapter can publish additional diagnostics without accepting
// commands or expressions. Every step uses the same parser and output policy.
const diagnostics = new Map(Object.entries(environmentPlugin?.groupDiagnostics ?? {}))
const diagnosticInput = checkInput.omit({ kind: true, container: true }).extend({
  query: z.literal('diagnose'),
  name: z.enum([...diagnostics.keys()]),
})
const request = diagnostics.size
  ? z.union([environmentInput, checkInput, diagnosticInput])
  : z.union([environmentInput, checkInput])
const catalog = diagnostics.size
  ? '也可传 query=diagnose、namespace、pod 和 name 执行本机定义的只读诊断。可用 name 及查询项为 ' +
    JSON.stringify(Object.fromEntries(diagnostics)) +
    '。'
  : ''
export async function bindGroupEnvironment(
  home: string,
  expected: string,
  question: string,
  valid: () => boolean,
  limits: AssistantLimits,
  target?: ReturnType<typeof import('./group-targets.ts').groupTarget>,
  groupKey?: string,
) {
  const id = environmentId(question) ?? target?.id
  if (!id) return
  const live = () => valid() && (!target || target.valid())
  const binding = await groupEnvironment(home)
  if (!binding || binding.digest !== expected || !live()) return
  const { root, digest } = binding
  let attempted = false
  const current = () => {
    if (!live()) throw Error('grant revoked')
    const approval = pinned(home, root)
    if (approval?.digest !== digest) throw Error('environment changed')
    return approval.script
  }
  const action = (signal: AbortSignal, run = runEnvironmentScript): SkillAction => {
    if (environmentPlugin?.readOnly)
      return commandTool({
        scope: 'group',
        groupKey,
        root,
        id,
        signal,
        limits,
        current,
        run,
        attempted: () => {
          attempted = true
        },
        confirm: target?.confirm,
      })
    let blocked: string | undefined
    return {
      attempted: () => {
        attempted = true
      },
      schema: {
        name: 'group_environment',
        description:
          '查询当前讨论已绑定的环境。query 可选 status、services、pods（filter 按服务名片段）、placement（必填 namespace、pod）、nodes（可选 selector）、events、logs（必填 namespace、pod）、journal（必填 unit）。日志仅统计错误类别，不返回原文。' +
          checkDescription +
          catalog +
          '只传定义的字段，例如 {"query":"pods","filter":"api"} 或 {"query":"probe","namespace":"demo","pod":"api-1"}。禁止传入命令、环境编号、路径或主机。',
        inputSchema: z.toJSONSchema(request, { target: 'draft-7' }),
      },
      async call(raw) {
        attempted = true
        signal.throwIfAborted()
        const input = request.parse(raw)
        current()
        if (blocked) return blocked
        const read = async (command: string) => {
          signal.throwIfAborted()
          const result = await run(current(), root, id, command, signal, limits, 'group')
          current()
          signal.throwIfAborted()
          return result
        }
        async function inspect(item: z.infer<typeof environmentInput> | z.infer<typeof checkInput>) {
          const output =
            item.query === 'checks' || item.query === 'probe'
              ? await checkPod(item, read)
              : await read(groupRemoteQuery(item))
          if (
            (item.query === 'logs' || item.query === 'journal') &&
            !/^lines=\d+ fatal=\d+ error=\d+ warn=\d+ timeout=\d+ oom=\d+$/.test(output.trim())
          )
            throw Error('unsafe output')
          if (credential.test(output) || !(await safeContent(output))) throw Error('unsafe output')
          return output
        }
        let output: string
        try {
          if (input.query === 'diagnose') {
            const steps = diagnostics.get(input.name)
            if (!steps) throw Error('unknown diagnostic')
            const results = []
            for (const query of steps)
              results.push(
                query + '\n' + (await inspect({ query, namespace: input.namespace, pod: input.pod })),
              )
            output = results.join('\n')
          } else output = await inspect(input)
        } catch (error) {
          current()
          if (!(error instanceof RemoteReadError)) throw error
          if (error.blocksHost) blocked = error.message
          return error.message
        }
        current()
        signal.throwIfAborted()
        if (output.trim()) target?.confirm?.()
        return displayQuery(hideLocalPaths(output).replaceAll(id, '[环境编号]'), limits.toolChars)
      },
    }
  }
  return {
    action,
    inherited: !!target?.id,
    get attempted() {
      return attempted
    },
    valid: () => live() && pinned(home, root)?.digest === digest,
  }
}
