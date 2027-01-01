import type { Bot, BotRight } from './shared.ts'

export type AssetKind = 'knowledge' | 'skill'
export type LocalSkill = {
  environment?: { label: string; verified: boolean; saved: boolean }
  name: string
  source: string
  description: string
  references: number
  digest?: string
  status: 'available' | 'granted' | 'changed' | 'missing'
  excluded: string[]
}
export type AssetGroups = {
  // Missing mode is the original explicit allowlist, including private-only versions.
  groupMode?: 'default' | 'all'
  groups: string[]
  excludedGroups?: string[]
}
export type GroupDefaults = Partial<Record<AssetKind, { enabled: boolean; excluded: string[] }>>
export type ReleaseState = 'draft' | 'pending' | 'rejected' | 'approved' | 'published'
export type AssetRevision = AssetGroups & {
  version: number
  private: boolean
  groupsExpired?: boolean
  content: string
  author: string
  submitted: number
  state: ReleaseState
  reviewer?: string
  reviewerGrant?: string
  reviewed?: number
  comment?: string
  publisher?: string
  direct?: boolean
  released?: number
}
export type TeamAsset = {
  id: string
  bot: string
  name: string
  kind: AssetKind
  revision: string
  release?: string
  active?: number
  versions: AssetRevision[]
}
export type TeamView = {
  id: string
  name: string
  personal: boolean
  localSkills?: boolean
  allowGroupId?: boolean
  groupDefaults?: GroupDefaults
  reviewRequired: boolean
  rights: BotRight[]
  revision: string
  members: { id: string; name: string; selected: boolean }[]
  groups: Bot['rules']
  context?: Bot['context']
  assets: (TeamAsset & { needsReview: number[] })[]
  events: { time: number; actor: string; action: string; name: string; version?: number }[]
}
export const groupIdPattern = /^oc_[a-zA-Z0-9_-]{1,157}$/
export const assetState = {
  draft: '草稿',
  pending: '待审核',
  rejected: '已退回',
  approved: '待发布',
  published: '已发布',
} as const
