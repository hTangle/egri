import { z } from 'zod'
import { botRights, remoteRights, modelPattern, type Member, type SessionSettings } from '../shared.ts'
import type { Store, Conversation } from './store.ts'
import { ensure } from './hub.ts'

const names = z.array(z.string().trim().min(1).max(256)).max(300)
export const grants = {
  grantVersion: z.string().max(64).optional(),
  botGrants: z
    .array(
      z.strictObject({
        bot: z.string().min(1).max(64),
        rights: z.array(z.enum(Object.keys(botRights) as (keyof typeof botRights)[])).max(10),
        members: names,
        groups: names,
      }),
    )
    .max(100)
    .optional(),
  projectGrants: z
    .array(
      z.strictObject({
        project: z.string().min(1).max(90),
        run: z.boolean(),
        write: z.boolean(),
        models: z.array(z.string().max(124).regex(modelPattern)).max(100),
      }),
    )
    .max(100)
    .optional(),
  remoteRights: z
    .array(z.enum(Object.keys(remoteRights) as (keyof typeof remoteRights)[]))
    .max(8)
    .optional(),
}
export function validateGrants(store: Store, edit: Member) {
  if (edit.role !== 'dev') {
    delete edit.projectGrants
    delete edit.remoteRights
  }
  if (edit.role !== 'botAdmin') delete edit.botGrants
  if (!edit.enabled) return
  const used = new Set<string>()
  for (const g of edit.botGrants ?? []) {
    const bot = store.bots.get(g.bot)
    ensure(bot && bot.backend !== 'personal' && !used.has(g.bot), '只能委派不同的团队智能体')
    used.add(g.bot)
    ensure(
      g.members.every((id) => id !== edit.id && store.accounts.get(id)?.role === 'member'),
      '只能委派普通成员',
    )
    ensure(
      g.groups.every((chat) => bot.rules.some((r) => r.platform === 'feishu' && r.chat === chat)),
      '请选择已有的群规则',
    )
  }
  for (const g of edit.projectGrants ?? []) {
    ensure(!used.has(g.project) && (!g.write || g.run), '项目重复或未授权运行')
    used.add(g.project)
  }
}
export function projectAccess(user: Member, project?: string, settings?: SessionSettings) {
  if (!user.enabled) return false
  if (user.role === 'admin') return true
  const grant = user.role === 'dev' && user.projectGrants?.find((g) => g.project === project)
  if (!grant) return false
  return (
    !settings ||
    (grant.run &&
      (grant.write || settings.mode === 'review') &&
      (grant.models.length === 0 || grant.models.includes(settings.model)))
  )
}
export function canRun(user: Member, session: Conversation) {
  return !!session.bot || projectAccess(user, session.project, session.pending ?? session.settings)
}
export function remoteAccess(user: Member, op: { op: string; field?: string; action?: string }) {
  if (!user.enabled) return false
  if (user.role === 'admin') return true
  if (user.role !== 'dev') return false
  // Bridge connections are bound to one account by the server. Never delegate
  // switching permission modes, importing history, or spawning arbitrary processes.
  switch (op.op) {
    case 'index':
    case 'detail':
    case 'older':
    case 'unlink':
      return true
    case 'files':
      return !!user.remoteRights?.includes('files')
    case 'decide':
      return !!user.remoteRights?.includes('approve')
    case 'action':
      return op.action === 'abort' && !!user.remoteRights?.includes('send')
    case 'send':
      return !!user.remoteRights?.includes('send')
    case 'change':
      if (!['model', 'effort'].includes(op.field ?? '')) return false
      return !!user.remoteRights?.includes('models')
    case 'models':
      return !!user.remoteRights?.includes('models')
    default:
      return false
  }
}
