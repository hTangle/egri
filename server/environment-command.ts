import { z } from 'zod'
import type { AssistantLimits } from '../shared.ts'
import { environmentPlugin } from './integration-plugins.ts'
import type { SkillAction } from './assistant-skill-control.ts'
import { displayQuery, redactText, RemoteReadError } from './assistant-query.ts'
import { runEnvironmentScript } from './environment-skill.ts'
import { safeContent } from './assistant-content.ts'
import { credential } from './runtime/steps.ts'
import { hideLocalPaths } from './assistant-paths.ts'

const request = z.strictObject({
  command: z
    .string()
    .trim()
    .min(1)
    .max(4096)
    .regex(/^[^\x00-\x1f\x7f]+$/),
})
const pipelineSchema = z
  .array(
    z
      .array(
        z
          .string()
          .max(8192)
          .regex(/^[^\x00-\x1f\x7f]*$/),
      )
      .min(1)
      .max(128),
  )
  .min(1)
  .max(12)

// The signed-off adapter decides which executables and operands are safe.
// Serialize every resulting argument as data. Only this code adds pipe syntax.
function serialize(value: unknown) {
  const parts = pipelineSchema.parse(value)
  const command = parts
    .map((argv) => {
      if (!/^[a-zA-Z][a-zA-Z0-9_.-]*$/.test(argv[0])) throw Error('invalid executable')
      return argv.map((arg) => "'" + arg.replaceAll("'", "'\\''") + "'").join(' ')
    })
    .join(' | ')
  if (command.length > 32768) throw Error('command too long')
  return parts.length === 1 ? command : 'set -o pipefail && ' + command
}

type Access = {
  scope: 'owner' | 'group'
  root: string
  id: string
  signal: AbortSignal
  limits?: AssistantLimits
  current: () => string
  attempted?: () => void
  confirm?: () => void
  run?: typeof runEnvironmentScript
}

export function commandTool({
  scope,
  root,
  id,
  signal,
  limits,
  current,
  attempted,
  confirm,
  run = runEnvironmentScript,
}: Access): SkillAction {
  const policy = environmentPlugin?.readOnly
  if (!policy) throw Error('no command policy')
  const checked = () => {
    signal.throwIfAborted()
    return current()
  }
  let blocked: string | undefined
  return {
    attempted,
    schema: {
      name: scope === 'group' ? 'group_environment' : 'environment_status',
      description:
        '对已绑定环境执行只读命令。args 传 JSON 字符串，字段 command。根据现场证据自行选择命令。' +
        policy.description,
      inputSchema: z.toJSONSchema(request, { target: 'draft-7' }),
    },
    async call(raw) {
      attempted?.()
      const { command } = request.parse(raw)
      const script = checked()
      if (blocked) return blocked
      let open = true,
        completed = false
      function check() {
        if (!open || checked() !== script) throw Error('environment changed')
      }
      const read = async (parts: string[][]) => {
        const compiled = serialize(parts)
        check()
        const data = await run(script, root, id, compiled, signal, limits, scope)
        check()
        completed = true
        return data
      }
      let output: string
      try {
        output = await policy.execute(command, { read, scope })
      } catch (error) {
        check()
        if (error instanceof RemoteReadError) {
          if (error.blocksHost) blocked = error.message
          return error.message
        }
        // The command, plugin errors and remote stderr are all private.
        throw Error('rejected environment command')
      } finally {
        open = false
      }
      if (checked() !== script) throw Error('environment changed')
      if (typeof output !== 'string' || !output.trim() || !completed) throw Error('no read result')
      const clean = hideLocalPaths(
        output.replaceAll(id, '[环境编号]').replace(/\b[a-f0-9]{24}\b/gi, '[编号]'),
      )
      if (credential.test(clean) || !(await safeContent(clean))) throw Error('unsafe output')
      if (checked() !== script) throw Error('environment changed')
      confirm?.()
      return scope === 'group' ? displayQuery(clean, limits?.toolChars) : redactText(clean)
    },
  }
}
