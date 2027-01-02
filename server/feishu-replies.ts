import type { Channel } from '../shared.ts'
import { replyParts } from './feishu-markdown.ts'
import { CardEditRejected } from './reply-progress.ts'
import type { Hub } from './hub.ts'
import { hash, type Conversation } from './store.ts'
import { groupRule } from './group-assistant.ts'
import { groupSkillPin } from './group-skill-grants.ts'
import { ownerReviewRoute } from './code/private-review.ts'
import { privateConfigCard } from './assistant-config.ts'
import { bounded, type PendingReply, type FeishuOutbox } from './feishu-outbox.ts'

// Snapshot the original route before calling the model. The in-memory group
// guard also checks the live event, but it cannot be restored across restart.
export function replyOrigin(
  hub: Hub,
  s: Conversation,
  to: Channel,
  sender?: string,
  senderHash = sender ? hash(sender) : undefined,
) {
  const bot = s.bot && hub.store.bots.get(s.bot)
  const pin =
    bot &&
    bot.backend === 'personal' &&
    to.group &&
    hub.groupSkillHome &&
    groupSkillPin(hub.store, bot.id, to.chat)
  const repositories = bot && to.group && hub.sharing?.groupPin(bot.id, senderHash)
  const policy = hash(
    JSON.stringify([
      hub.platformBots.feishu,
      hub.store.accounts.get(s.owner)?.ids.feishu,
      bot && bot.policy,
      bot && to.group && groupRule(bot, to.chat),
      ...(s.teamEpoch ? [s.teamEpoch] : []),
      ...(pin ? [pin] : []),
      ...(repositories ? [repositories] : []),
    ]),
  )
  return { scope: hub.outbox?.scope(), sender: senderHash, policy }
}

export function enqueueReply(
  hub: Hub,
  s: Conversation,
  id: string,
  text: string,
  card?: PendingReply['card'],
  mrReview?: true,
  ownerConfig?: string,
) {
  const { replyTo: to, replyOrigin: origin, bot } = s
  const outbox = hub.outbox
  if (!bot || !to || !outbox || !origin?.scope || origin.scope !== outbox.scope() || s.codeVersion) return
  return outbox.enqueue(
    {
      kind: 'reply',
      privateScope: s.privateTurn?.scope,
      mrReview,
      ownerConfig,
      card: ownerConfig ? undefined : card,
      to,
      session: s.id,
      text,
      owner: s.owner,
      bot,
      policy: origin.policy,
      sender: origin.sender,
      groupOrigin: origin.groupOrigin,
    },
    id,
  )
}

export function currentReply(hub: Hub, job: PendingReply) {
  const current = hub.store.sessions.get(job.session)
  if (
    !current ||
    current.archived ||
    current.codeVersion ||
    current.holdReply ||
    current.owner !== job.owner ||
    current.bot !== job.bot
  )
    return false
  const origin = replyOrigin(hub, current, job.to, undefined, job.sender)
  if (job.dispatchBinding && !hub.native?.dispatches.matches(current.id, job.dispatchBinding)) return false
  if ((job.mrReview || job.ownerConfig) && !ownerReviewRoute(hub, current, job.to, job.sender)) return false
  if (job.ownerConfig && !privateConfigCard(hub, current, job.ownerConfig)) return false
  return (
    origin.scope === job.scope &&
    origin.policy === job.policy &&
    (!job.to.group || !!hub.groupActive(current, job.to)) &&
    (!job.sender ||
      !hub.store.accounts
        .all()
        .some((a) => !a.enabled && a.ids.feishu && hash(a.ids.feishu) === job.sender))
  )
}

export function deliveryParts(text: string, job?: PendingReply) {
  if (job?.parts) return job.parts
  // Do not reinterpret an index already committed by an older outbox.
  if (job && (job.part || job.attemptedPart !== undefined || job.card?.attempted))
    return text.match(/[\s\S]{1,3000}/gu) ?? []
  return replyParts(text)
}

export function sendReply(
  hub: Hub,
  outbox: FeishuOutbox,
  job: PendingReply,
  parts: string[],
  allowed: () => boolean,
) {
  // Persist the same chunks with the first edit/UUID. A legacy progress
  // port may already have rendered the first chunk on its original card.
  if (!job.ownerConfig) job.parts = parts
  if (job.editing) {
    job.text = parts.join('\n\n')
    delete job.editing
    outbox.save(job)
  }
  return outbox.run(
    job,
    allowed,
    async (cursor, guard) => {
      // A private card is addressed by the bound owner ID, never the chat ID.
      // No details go through regular card edits, text fallbacks or the queue.
      if (job.ownerConfig) {
        if (cursor.part > 0) return
        guard()
        const current = hub.store.sessions.get(job.session)
        const card = current && privateConfigCard(hub, current, job.ownerConfig)
        const send = hub.topicPort?.('feishu')?.ownerReport
        if (!card || !send || !currentReply(hub, job)) throw Error('私密卡片授权已变化')
        await bounded(send(card.owner, card.text, cursor.uuid(0)), cursor.signal)
        cursor.confirm(0)
        return
      }
      for (let i = cursor.part; i < parts.length; i++) {
        guard()
        if (i === 0 && job.card) {
          const port = hub.progressPort?.(job.to)
          if (job.card.attempted && port?.confirmed) {
            const matched = await bounded(
              port.confirmed(job.card.id, parts[i]!, job.card.seconds, !!job.card.stream),
              cursor.signal,
              4000,
            ).catch(() => false)
            if (matched) {
              cursor.confirm(i)
              if (job.groupOrigin)
                hub.store.notebook.link(job.bot, job.to.chat, job.groupOrigin, job.card.id)
              continue
            }
            guard()
          }
          const update = port?.update
          if (!update) throw Error('原进度卡不可用')
          const first = !job.card.attempted
          job.card.attempted = true
          if (job.card.stream) job.card.stream.sequence++
          outbox.save(job)
          try {
            await bounded(
              update(job.card.id, {
                phase: 'done',
                seconds: job.card.seconds,
                answer: parts[i],
                ...(job.card.stream ? { stream: job.card.stream } : {}),
              }),
              cursor.signal,
              4000,
            )
            cursor.confirm(i)
            if (job.groupOrigin) hub.store.notebook.link(job.bot, job.to.chat, job.groupOrigin, job.card.id)
            continue
          } catch (error) {
            // Only an explicit refusal of the very first edit permits a message
            // fallback. A prior unacknowledged edit might have succeeded.
            if (!first || !(error instanceof CardEditRejected)) throw error
            guard()
            delete job.card
            outbox.save(job)
          }
        }
        let sent: string | undefined
        if (job.dispatchTitle) {
          const send = hub.topicPort?.('feishu')?.privateResult
          if (!send || !job.dispatchBinding || job.to.group || job.to.thread || job.to.quote)
            throw Error('本人私聊结果通道不可用')
          await bounded(send(job.to.chat, job.dispatchTitle, parts[i], cursor.uuid(i)), cursor.signal)
        } else {
          // A post may be read back as formatted cells instead of its original
          // Markdown. Keep the confirmed ID under the original private binding.
          await bounded(
            hub.send(job.to, parts[i], cursor.uuid(i), {
              markdown: true,
              onSent: (id) => {
                sent = id
              },
            }),
            cursor.signal,
          )
        }
        cursor.confirm(i)
        if (sent && job.groupOrigin) hub.store.notebook.link(job.bot, job.to.chat, job.groupOrigin, sent)
        if (sent && job.privateScope) hub.rememberCard?.(job.privateScope, sent)
      }
    },
    () => {
      hub.store.delivery(job.session, job.id, 'retrying')
      hub.changed()
    },
  )
}
