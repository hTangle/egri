import type { Security } from './assistant-security.ts'
import { safeContent, screenedPrompt } from './assistant-content.ts'
import type { Consultation } from './assistant-process.ts'
import type { TimeoutSettings } from '../timeouts.ts'
import { createHmac, randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execute } from './runner.ts'
import { executionDeadline } from './execution-deadline.ts'
import { failureNotices } from './reply-progress.ts'
import { ReadViewCache } from './assistant-view.ts'
import { stageSkills } from './assistant-skills.ts'
import { stageGroupSkills, type GroupSkillTurn } from './group-skills.ts'
import { assistantReads, type ReadAccess } from './assistant-reads.ts'
import { assistantDefaults, type EffectiveLimits, type Job, type Result } from '../shared.ts'

export type Assistant = (
  job: Job & {
    timing?: Pick<EffectiveLimits, 'idleMinutes'>
    timeouts?: Pick<TimeoutSettings, 'codingIdleMinutes'>
    security?: Security
    network?: import('../shared.ts').NetworkGrant
    group?: boolean
    nativeSkills?: GroupSkillTurn
    mrReview?: true
    readAccess?: ReadAccess
    onText?: (delta: string, decisions?: Result['assistantCalls']) => void
    cacheScope?: string
    reuse?: Consultation
    schedule?: import('./runtime/schedule-tool.ts').ScheduleTool
  },
  signal: AbortSignal,
  progress?: (step: string) => void,
) => Promise<Result>

// A process-local pseudonym for provider cache affinity. No --resume or persisted CLI session.
// Never share it across conversations, memory boundaries, models or system prompts.
const cacheKey = randomBytes(32)
export function assistantSession(job: Parameters<Assistant>[0]) {
  if (job.group || !job.cacheScope) return
  const b = createHmac('sha256', cacheKey)
    .update(JSON.stringify([job.session, job.cacheScope, job.botModel, job.system]))
    .digest()
  b[6] = (b[6] & 15) | 64
  b[8] = (b[8] & 63) | 128
  const hex = b.toString('hex')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join(
    '-',
  )
}

// Only the authenticated owner's direct conversation can supply readAccess.
export const personalAssistant: Assistant = async (job, signal, progress = () => {}) => {
  const dir = await mkdtemp(join(tmpdir(), 'egri-assistant-'))
  const views = new ReadViewCache()
  let retained = false
  const review = job.mrReview && !job.group
  const timing = job.timing ?? assistantDefaults
  const customIdle = timing.idleMinutes !== assistantDefaults.idleMinutes
  const timeout = new AbortController()
  const active = AbortSignal.any([signal, timeout.signal])
  const deadline = executionDeadline(
    review ? 'interactive' : 'idleOnly',
    () => timeout.abort(),
    timing,
    job.timeouts,
  )
  try {
    signal.throwIfAborted()
    const prompt = await screenedPrompt(job.prompt)
    if (prompt === undefined || !(await safeContent(job.system ?? ''))) {
      job.security?.log('prompt', 'sensitive')
      return { error: '本轮资料可能含有凭据，未发送到模型。请移除敏感信息后重试。' }
    }
    if (prompt !== job.prompt) {
      job.security?.log('prompt', 'filtered')
      job = { ...job, prompt, reuse: undefined }
    }
    if (job.security && !job.security.valid()) {
      job.security.log('prompt', 'revoked')
      return { error: '授权已变化，请重新提问。' }
    }
    const result = await execute(
      job,
      job.group ? 'group' : 'personal',
      dir,
      active,
      progress,
      assistantSession(job),
      job.group || review ? undefined : job.schedule,
      deadline.progress,
      job.group && job.nativeSkills
        ? await stageGroupSkills(dir, job.nativeSkills)
        : job.readAccess && !review && !job.group
          ? assistantReads(
              { ...job.readAccess, security: job.security, views },
              active,
              dir,
              await stageSkills(dir, undefined, job.readAccess.dispatchOnly, job.readAccess.permissions),
            )
          : undefined,
      job.onText,
      !review && !job.images?.length && job.reuse && !!job.group === (job.reuse.mode === 'blank')
        ? {
            ...job.reuse,
            retain: () => {
              retained = true
            },
          }
        : undefined,
      job.security,
      !review && !job.readAccess?.dispatchOnly ? job.network : undefined,
    )
    if ((job.network || job.readAccess?.bashNetwork) && job.security && !job.security.valid())
      return { error: '授权已变化，已丢弃本轮结果。', usage: result.usage }
    if (job.group && job.nativeSkills && !job.nativeSkills.valid())
      return { error: '群技能授权已变化，已丢弃本轮结果。', usage: result.usage }
    if (job.readAccess && !job.readAccess.valid())
      return { error: '本人会话或授权已变化，本轮只读结果已丢弃。', usage: result.usage }
    if (timeout.signal.aborted && !signal.aborted && (review || result.failure !== 'limited'))
      return {
        ...(result.usage ? { usage: result.usage } : {}),
        failure: review ? 'timeout' : customIdle ? 'configuredIdle' : 'assistantIdle',
        ...(review ? { reviewTimeout: 'reviewIdle' as const } : {}),
        error: review
          ? failureNotices.reviewIdle
          : customIdle
            ? '连续 ' + timing.idleMinutes + ' 分钟没有新的模型输出或工具进展，已停止本轮，未自动重发。'
            : failureNotices.assistantIdle,
      }
    return result
  } finally {
    timeout.abort()
    deadline.stop()
    await Promise.all([views.close(), !retained && rm(dir, { recursive: true, force: true })])
  }
}
