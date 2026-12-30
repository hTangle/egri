import type { Member, Platform } from '../shared.ts'

// Check the sender, never the owner of a shared group transcript.
export function platformAdmin(user: Member | undefined, platform: Platform, sender?: string) {
  return !!(sender && user?.enabled && user.role === 'admin' && user.ids[platform] === sender)
}

export const platformReadOnly = '只有已绑定的工作台管理员可以从办公平台发起开发操作。'
