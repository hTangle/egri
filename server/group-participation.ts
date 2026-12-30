import { createHash } from 'node:crypto'
import {
  participationAllowed,
  participationPreview,
  participationSeconds,
  type Bot,
  type GroupPolicy,
  type Source,
} from '../shared.ts'
import type { AssistantRetrieval } from './assistant-retrieval.ts'
import { credential } from './runtime/steps.ts'

const resolved = /已经解决|已解决|不用回复|不用了|搞定了|不需要帮|解决了|不用看了|无需回复|不必回复|已处理/
function eligible(bot: Bot, rule: GroupPolicy | undefined, e: Source) {
  const mode = rule?.participation
  if (
    !bot.enabled ||
    bot.backend !== 'personal' ||
    (bot.policy && bot.policy !== 'auto') ||
    rule?.activity !== 'mention' ||
    !mode ||
    mode === 'off' ||
    !e.group ||
    e.mention ||
    e.imageKeys?.length ||
    e.addressed
  )
    return false
  const text = e.text.trim()
  if (credential.test(text) || (e.created && Math.abs(Date.now() - e.created) > 120000)) return false
  return participationAllowed(text)
}

export function candidate(bot: Bot, rule: GroupPolicy | undefined, e: Source, index?: AssistantRetrieval) {
  const mode = rule?.participation
  if (!mode || !eligible(bot, rule, e)) return false
  const s = index?.get(e)?.scores
  if (!s) return participationPreview(mode, e.text)
  // Broad shortlist only. A reply still requires an affirmative decision
  // from the same generation that supplies the text.
  if (s.other > Math.max(s.help, s.incident, s.question, s.code) + 0.05) return false
  return (
    participationPreview(mode, e.text) ||
    (s.help >= 0.56 && s.help > Math.max(s.other, s.discussion, s.question) + 0.025) ||
    (mode !== 'low' && Math.max(s.question, s.code) >= 0.64 && Math.max(s.question, s.code) > s.other) ||
    (mode === 'high' && s.incident >= 0.63 && s.incident > s.other)
  )
}

type Task = {
  bot: string
  chat: string
  proactive: boolean
  sender: string
  scope: string
  created: number
  run: (signal: AbortSignal) => Promise<void>
}

export class GroupQueue {
  private waiting: Task[] = []
  private active = new Map<string, { task: Task; control: AbortController; done: Promise<void> }>()
  private repeats = new Map<string, number>()
  private nextCheck = new Map<string, number>()
  private closed = false

  // Keep burst traffic out of the encoder during cooldown. A later @ or
  // withdrawal supersedes a pending local lookup before it reserves a turn.
  private screening = new Map<string, { bot: string; event: Source }>()
  get busy() {
    return !!(this.active.size || this.waiting.length || this.screening.size)
  }
  async screen(bot: Bot, rule: GroupPolicy | undefined, e: Source, index: AssistantRetrieval) {
    if (
      this.closed ||
      !eligible(bot, rule, e) ||
      this.waiting.length ||
      this.active.has(e.chat) ||
      this.screening.size >= 8 ||
      this.screening.has(e.chat) ||
      (this.nextCheck.get(e.chat) ?? 0) > Date.now()
    )
      return false
    this.screening.set(e.chat, { bot: bot.id, event: e })
    try {
      await index.prepare(e)
      return !this.closed && this.screening.get(e.chat)?.event === e
    } finally {
      if (this.screening.get(e.chat)?.event === e) this.screening.delete(e.chat)
    }
  }

  submit(bot: Bot, rule: GroupPolicy, e: Source, run: Task['run']) {
    if (this.closed) return
    const task = {
      bot: bot.id,
      chat: e.chat,
      proactive: !e.mention,
      sender: e.sender,
      scope: e.threadId || e.root || e.parent || '',
      created: e.created ?? Date.now(),
      run,
    }
    if (task.proactive) {
      const mode = rule.participation
      const now = Date.now()
      if (
        !mode ||
        mode === 'off' ||
        this.waiting.length ||
        this.active.has(e.chat) ||
        this.active.size >= 3 ||
        [...this.active.values()].some((v) => v.task.proactive) ||
        (this.nextCheck.get(e.chat) ?? 0) > now
      )
        return
      const digest = createHash('sha256')
        .update(
          JSON.stringify([
            bot.id,
            e.chat,
            task.scope,
            e.text.normalize('NFKC').trim().replace(/\s+/g, ' '),
          ]),
        )
        .digest('hex')
      if ((this.repeats.get(digest) ?? 0) > now) return
      for (const [id, end] of this.repeats) if (end <= now) this.repeats.delete(id)
      if (this.repeats.size >= 1024) this.repeats.delete(this.repeats.keys().next().value!)
      this.repeats.set(digest, now + 30 * 60000)
      for (const [chat, until] of this.nextCheck) if (until <= now) this.nextCheck.delete(chat)
      this.nextCheck.set(e.chat, now + participationSeconds(rule) * 1000)
    } else {
      this.screening.delete(e.chat)
      if (this.waiting.length >= 60 || this.waiting.filter((t) => t.chat === e.chat).length >= 12)
        return '群助手队列已满，请稍后再问。'
      for (const { task: running, control } of this.active.values())
        if (running.proactive && (running.chat === e.chat || this.active.size >= 3)) control.abort()
    }
    this.waiting.push(task)
    this.drain()
  }
  withdraw(e: Source) {
    if (!resolved.test(e.text.trim())) return
    const pending = this.screening.get(e.chat)?.event
    if (
      pending &&
      pending.sender === e.sender &&
      (pending.threadId || pending.root || pending.parent || '') ===
        (e.threadId || e.root || e.parent || '') &&
      (!e.created || !pending.created || e.created >= pending.created)
    )
      this.screening.delete(e.chat)
    const slot = this.active.get(e.chat)
    if (
      !slot?.task.proactive ||
      (e.created && e.created < slot.task.created) ||
      slot.task.sender !== e.sender ||
      slot.task.scope !== (e.threadId || e.root || e.parent || '')
    )
      return
    slot.control.abort()
  }
  private drain() {
    while (!this.closed && this.active.size < 3) {
      const index = this.waiting.findIndex((t) => !this.active.has(t.chat))
      if (index < 0) break
      const [task] = this.waiting.splice(index, 1)
      const control = new AbortController()
      const done = task
        .run(control.signal)
        .catch(() => {
          if (!control.signal.aborted) console.error('群助手处理失败')
        })
        .finally(() => {
          this.active.delete(task.chat)
          this.drain()
        })
      this.active.set(task.chat, { task, control, done })
    }
  }
  cancel(bot: string, matches: (chat: string) => boolean = () => true) {
    for (const [chat, entry] of this.screening)
      if (entry.bot === bot && matches(chat)) this.screening.delete(chat)
    const stale = (t: Task) => t.bot === bot && matches(t.chat)
    this.waiting = this.waiting.filter((t) => !stale(t))
    for (const { task, control } of this.active.values()) if (stale(task)) control.abort()
  }
  async close() {
    this.closed = true
    this.waiting = []
    for (const slot of this.active.values()) slot.control.abort()
    await Promise.allSettled([...this.active.values()].map((v) => v.done))
  }
}
