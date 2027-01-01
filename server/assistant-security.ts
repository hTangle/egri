import { projectToolNames } from './project-tools.ts'
import { createHmac } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { safeContent } from './assistant-content.ts'

type Scope = 'owner' | 'member' | 'group' | 'scheduled' | 'repository'
type Decision = 'allowed' | 'filtered' | 'scope' | 'revoked' | 'invalid' | 'sensitive' | 'unavailable'
const common = new Set(['egri_reply', 'egri_sources'])
const owner = new Set([
  'egri_task',
  'egri_privacy',
  'egri_dispatch',
  'egri_schedule',
  'environment_status',
  'readonly_bash',
  ...projectToolNames,
])
const group = new Set(['egri_participate', 'egri_topics'])
const operations = new Set([
  ...common,
  ...owner,
  ...group,
  'egri_memory',
  'skill',
  'repository',
  'project',
  'prompt',
])

// This object stays on the server. Scope, actor and live checks come from the
// authenticated turn, never from the prompt, tool arguments or a worker.
export function securityContext(
  db: DatabaseSync,
  scope: Scope,
  actor: string,
  resource: string,
  valid: () => boolean,
) {
  const { salt } = db.prepare('SELECT salt FROM assistant_audit_key WHERE id=1').get() as { salt: string }
  const tag = (value: string) => createHmac('sha256', salt).update(value).digest('hex').slice(0, 20)
  return {
    valid,
    scope,
    log(tool: string, decision: Decision, target = resource) {
      const op = operations.has(tool) ? tool : 'unknown'
      db.prepare(
        'INSERT INTO assistant_audit(time,scope,actor,tool,resource,decision) VALUES(?,?,?,?,?,?)',
      ).run(Date.now(), scope, tag(actor), op, tag(target), decision)
    },
  }
}
export type Security = ReturnType<typeof securityContext>

export function permits(scope: Scope, name: string) {
  if (common.has(name)) return true
  if (name === 'skill') return scope === 'owner' || scope === 'group'
  if (name === 'egri_memory') return scope === 'owner' || scope === 'member'
  if (group.has(name)) return scope === 'group'
  return scope === 'owner' && owner.has(name)
}

type Reply = { behavior: string; updatedInput?: { args: string }; message?: string }
export async function guardedCall(
  scope: Scope,
  security: Security | undefined,
  name: string,
  resource: string | undefined,
  check: () => void,
  call: () => Promise<Reply>,
) {
  function deny(reason: Decision) {
    security?.log(name, reason, resource)
    return { behavior: 'deny', message: '本轮无此权限、参数无效或内容受保护，请勿重试。' }
  }
  function current() {
    try {
      check()
      return !security || security.valid()
    } catch {
      return false
    }
  }
  if (!permits(scope, name) || (security && !permits(security.scope, name))) return deny('scope')
  if (!current()) return deny('revoked')
  const result = await call()
  if (!current()) return deny('revoked')
  if (result.behavior !== 'allow' || !result.updatedInput) return deny('invalid')
  if (!(await safeContent(result.updatedInput.args))) return deny('sensitive')
  if (!current()) return deny('revoked')
  security?.log(name, 'allowed', resource)
  return result
}
