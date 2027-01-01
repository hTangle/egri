import type { Bot, Job, Message, MemoryTrace, Result } from '../shared.ts'
import type { trackingForTurn } from './assistant-tracking.ts'
import type { Hub } from './hub.ts'
import { key, type Conversation } from './store.ts'
import { validated } from './assistant-actions.ts'
import { memoryReply, wantsMemoryChange } from './agent-memory.ts'
import { hideLocalPaths } from './assistant-paths.ts'
import { privateOutput, privateReply } from './bot-privacy.ts'
import { hasToolMarkup } from './tool-markup.ts'
import { failureNotices } from './reply-progress.ts'
import { inlineSystem, memoryPrompt, splitReply, type MemoryInput } from './memory-decision.ts'
import { containsControl, unconfirmedReceipt } from './reply-envelope.ts'
import { replyOrigin } from './feishu-replies.ts'

export type MemoryTurn = {
  initial: Conversation
  bot: Bot
  configured: Bot
  input: MemoryInput
  id: string
}

export function memoryTurn(
  hub: Hub,
  initial: Conversation,
  bot: Bot,
  question?: Message,
): MemoryTurn | undefined {
  if (!question || !initial.job || (bot.backend === 'personal' && initial.owner !== 'admin')) return
  const input = hub.store.memory.snapshot(bot, initial, question)
  if (!input) return
  // A web session can select a different request model. Keep the saved
  // configuration for revocation checks and the effective model for inference.
  const configured =
    initial.botModel && question.source === 'web' && !initial.scheduleId ? hub.store.bots.get(bot.id) : bot
  if (!configured) return
  return { initial, bot, configured, input, id: key() }
}

function current(hub: Hub, { initial, bot, configured, input }: MemoryTurn) {
  const { store } = hub
  const s = store.sessions.get(initial.id)
  const owner = store.accounts.get(initial.owner)
  if (
    !s ||
    !owner ||
    s.owner !== initial.owner ||
    !hub.canRead(owner, s) ||
    s.job !== initial.job ||
    s.status !== 'running' ||
    JSON.stringify(store.bots.get(bot.id)) !== JSON.stringify(configured) ||
    JSON.stringify(s.botModel) !== JSON.stringify(initial.botModel) ||
    JSON.stringify(s.links) !== JSON.stringify(initial.links) ||
    s.codeVersion ||
    s.code ||
    s.bot !== bot.id ||
    store.history(s.id, 1)[0]?.id !== input.message
  )
    return
  if (s.replyTo) {
    const origin = replyOrigin(hub, s, s.replyTo)
    if (
      !s.replyOrigin ||
      s.replyOrigin.policy !== origin.policy ||
      s.replyOrigin.scope !== origin.scope ||
      !s.links.some((l) => JSON.stringify(l) === JSON.stringify(s.replyTo))
    )
      return
  }
  return s
}

export function cacheScope(hub: Hub, s: Conversation, lane: string) {
  return JSON.stringify([lane, s.bot, s.owner, s.codeVersion, hub.store.memory.boundary(s)])
}

// Temporary numbers address only the shortlist. The partition revision also
// detects concurrent edits to records outside that shortlist.
export async function memoryJob(
  hub: Hub,
  turn: MemoryTurn,
  system: string,
  context: { inputs: { role: string; content: string }[]; prior?: MemoryTrace },
  signal: AbortSignal,
  tracking?: Pick<ReturnType<typeof trackingForTurn>, 'instructions' | 'tasks'>,
): Promise<Job | undefined> {
  const { initial: s, bot, input } = turn
  const book = hub.store.memory
  const selection = await book.index.select(
    { bot: bot.id, owner: s.owner },
    input.question,
    signal,
    context.prior,
  )
  if (signal.aborted || !current(hub, turn) || book.version(bot.id, s.owner) !== input.revision) return
  turn.input = {
    ...input,
    ...selection,
  }
  return {
    assistantTools: ['egri_memory'],
    agent: 'claude',
    id: turn.id,
    session: s.id,
    botModel: bot.backend === 'claude' ? s.pendingBotModel : bot.model,
    system: [
      system,
      inlineSystem,
      tracking?.instructions,
      tracking && 'doneRefs 和 pausedRefs 分别列出本轮已完成、已暂停跟踪的待办编号。',
    ]
      .filter(Boolean)
      .join('\n\n'),
    prompt: memoryPrompt(turn.input, {
      history: context.inputs.slice(0, -1),
      tracked: tracking?.tasks,
      tasks: tracking ? undefined : s.tasks?.map(({ title, done }) => ({ title, done })),
    }),
  }
}

export const changedMemory = '会话状态已变化，请重新提问。'

function checkpoint(hub: Hub, turn: MemoryTurn, decision?: Record<string, unknown> | null) {
  return hub.store.transaction(() => {
    const session = current(hub, turn)
    if (session) return hub.store.memory.apply(turn.bot, session, turn.input, decision)
  })
}

export function memoryAnswer(hub: Hub, turn: MemoryTurn, result: Result): Result {
  if (result.error) return { error: result.error, failure: result.failure, usage: result.usage }
  // An old envelope can supply display text only, never authorization.
  const body = splitReply(result.answer, turn.input)
  const answer = body?.answer
  const memory = validated(result, 'egri_memory')
  const blocked =
    answer &&
    (answer === privateReply ||
      hasToolMarkup(answer) ||
      containsControl(answer) ||
      privateOutput(answer, turn.bot))
  const proposal = memory && !blocked && (answer || !result.answer) ? JSON.stringify(memory) : undefined
  // Never partially rewrite a memory update or change the targets of a merge.
  const decision =
    proposal && proposal.length <= 8000 && hideLocalPaths(proposal, hub.personalRoots) === proposal
      ? memory
      : undefined
  const explicit = wantsMemoryChange(turn.input)
  const plain =
    !Object.hasOwn(result.assistantCalls ?? {}, 'egri_memory') &&
    body?.plain &&
    answer &&
    !blocked &&
    !explicit &&
    !unconfirmedReceipt(answer)
  let trace: MemoryTrace | undefined
  try {
    trace = checkpoint(hub, turn, plain ? null : decision)
  } catch (error) {
    // Only after SQLite rolled the entire transaction back. Recheck scope,
    // version and pending message, without replaying the failed write.
    if (!decision || hub.store.db.isTransaction) throw error
    trace = checkpoint(hub, turn)
  }
  if (!trace) return { error: changedMemory, usage: result.usage }
  if (blocked) return { answer: privateReply, usage: result.usage }
  if (
    trace.state === 'unavailable' &&
    memory?.action === 'review' &&
    (explicit ||
      !answer ||
      (turn.input.records.length >= 2 && Array.isArray(memory.changes) && memory.changes.length >= 2))
  )
    return {
      error: '这次更正未完成，原记忆未改变。请逐条说明要更正的内容。',
      failure: 'format',
      usage: result.usage,
    }
  const notice = memoryReply(trace)
  // A revoked scope, a pending correction or an explicit memory operation
  // must use the authoritative server result, never a model-generated receipt.
  const failed = trace.state === 'unavailable' || trace.skipped || trace.state === 'conflict'
  if (notice && (!failed || explicit || !answer || memory?.action === 'conflict'))
    return { answer: notice, usage: result.usage }
  if (trace.saved && explicit && (!answer || !unconfirmedReceipt(answer)))
    return { answer: [answer, '已保存到你的长期记忆。'].filter(Boolean).join('\n\n'), usage: result.usage }
  if (answer && !(trace.skipped && explicit) && (trace.saved || !unconfirmedReceipt(answer)))
    return { answer, usage: result.usage }
  if (notice) return { answer: notice, usage: result.usage }
  if (trace.skipped)
    return { answer: '本轮未保存记忆，请在「我的记忆」中核对内容和设置。', usage: result.usage }
  if (trace.retired) return { answer: '已移除一条失效的自动记忆。', usage: result.usage }
  return { error: failureNotices.format, failure: 'format', usage: result.usage }
}
