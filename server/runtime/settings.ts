import { z } from 'zod'
import { isAcpPlugin, manualCompact, nativePermissions } from '../../shared.ts'
import { ensure } from '../hub.ts'
import type { RuntimeAgent, Prompt } from './protocol.ts'
import type { Session } from './history/index.ts'
import { supportedEffort } from './models.ts'
import { validBotModel } from '../model-id.ts'

export const initialSettings = {
  model: z.string().trim().max(124).optional(),
  compactModel: z.string().trim().max(124).optional(),
  effort: z.string().max(32).optional(),
  permission: z.string().max(32).optional(),
  confirmFullAccess: z.literal(true).optional(),
}
export const changeSetting = z.strictObject({
  op: z.literal('change'),
  id: z.string().uuid(),
  field: z.enum(['model', 'compactModel', 'permission', 'effort']),
  value: z.string().trim().max(124),
  confirmFullAccess: z.literal(true).optional(),
})
type Values = {
  model?: string
  compactModel?: string
  permission?: string
  effort?: string
  confirmFullAccess?: true
}

export function validateSettings(agent: RuntimeAgent, v: Values) {
  const update: Pick<Values, 'model' | 'compactModel' | 'effort' | 'permission'> = {}
  if (v.compactModel !== undefined) {
    ensure(agent === 'claude', '当前 Agent 不支持单独设置压缩模型')
    ensure(!v.compactModel || validBotModel(v.compactModel), '压缩模型 ID 格式无效')
    update.compactModel = v.compactModel
  }
  if (v.model !== undefined) {
    ensure(!v.model || validBotModel(v.model), '模型 ID 格式无效')
    update.model = v.model
    update.effort = ''
  }
  if (v.permission !== undefined) {
    ensure(
      isAcpPlugin(agent)
        ? v.permission === 'default'
        : Object.hasOwn(nativePermissions[agent]!, v.permission),
      '当前 Agent 不支持该权限模式',
    )
    ensure(v.permission !== 'full-access' || v.confirmFullAccess, '请在工作台确认 Full Access 风险', 403)
    update.permission = v.permission
  }
  if (v.effort !== undefined) {
    ensure(agent !== 'opencode' && (!v.effort || supportedEffort(agent, v.effort)), '不支持该思考强度')
    update.effort = v.effort
  }
  return update
}

// Snapshot the execution model without mutating the session or the CLI configuration.
export function turnModels(
  s: Session,
  text: string,
  interactive: boolean,
): Pick<Prompt, 'model' | 'effort' | 'manualCompact' | 'codexGateway'> {
  if (interactive && manualCompact(s.agent, text)) {
    ensure(s.nativeId, '当前会话还没有原生上下文可压缩', 409)
    return {
      manualCompact: true,
      model: s.compactModel || s.model || undefined,
      effort: s.compactModel ? undefined : s.effort || undefined,
    }
  }
  return {
    model: s.model || undefined,
    effort: s.effort || undefined,
    ...(s.agent === 'codex' && s.model && s.model === s.codexGatewayModel ? { codexGateway: true } : {}),
  }
}
