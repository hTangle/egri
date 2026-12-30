import { assistantTools } from '../../shared.ts'
import type { Schedule, Source } from '../../shared.ts'
import { ensure, type Hub } from '../hub.ts'
import { hash, type Conversation } from '../store.ts'
import { nativeOwner } from './http.ts'
import type { Schedules } from './schedules.ts'

export class PrivateSchedules {
  private hub: Hub
  private scheduler: Schedules
  constructor(hub: Hub, scheduler: Schedules) {
    this.hub = hub
    this.scheduler = scheduler
    scheduler.privateChat = this
  }

  private destination(id: string) {
    const hub = this.hub
    const owner = hub.store.accounts.get('admin')
    const s = hub.store.sessions.get(id.slice('private:'.length))
    const to = s?.links[0]
    const bot = s?.bot && hub.store.bots.get(s.bot)
    const scope = hub.outbox?.scope()
    ensure(
      owner &&
        nativeOwner(owner) &&
        owner.ids.feishu &&
        scope &&
        s &&
        s.owner === owner.id &&
        s.inbox === 'feishu' &&
        !s.archived &&
        !s.agent &&
        !s.code &&
        !s.codeVersion &&
        !s.groupOrigin &&
        !s.groupRoom &&
        s.links.length === 1 &&
        to?.platform === 'feishu' &&
        !to.group &&
        !to.thread &&
        bot &&
        hub.platformBots.feishu === bot.id &&
        bot.enabled &&
        (!bot.policy || bot.policy === 'auto') &&
        hub.canRead(owner, s),
      '需要本人已绑定且开启自动回复的机器人普通私聊',
      403,
    )
    const sender = owner.ids.feishu
    const binding = hash(
      JSON.stringify([
        scope,
        sender,
        to.chat,
        s.id,
        bot.id,
        bot.backend,
        bot.model,
        bot.prompt,
        bot.skills,
        bot.persona?.private,
      ]),
    )
    return { s, sender, binding }
  }
  binding(id: string) {
    return this.destination(id).binding
  }
  forTurn(s: Conversation, question: string, signal: AbortSignal, event?: Source) {
    if (
      !s.job ||
      (!event && !s.privateTurn) ||
      s.privateTurn?.quoted ||
      s.scheduleId ||
      s.owner !== 'admin' ||
      s.inbox !== 'feishu' ||
      !s.replyTo ||
      s.replyTo.group ||
      s.replyTo.thread ||
      s.holdReply ||
      event?.group ||
      event?.parent ||
      event?.root ||
      event?.threadId ||
      !s.replyOrigin?.sender ||
      !s.replyOrigin.scope
    )
      return
    // Only the tool for a new direct request is gated here. Existing tasks
    // retain their own binding and can still be paused from the workbench.
    const mayManage = () => {
      const bot = s.bot && this.hub.store.bots.get(s.bot)
      return !!bot && (bot.backend !== 'personal' || assistantTools(bot).schedules)
    }
    if (!mayManage()) return
    const id = 'private:' + s.id
    const job = s.job
    try {
      const { sender, binding } = this.destination(id)
      if (
        event &&
        (event.sender !== sender || event.platform !== 'feishu' || event.chat !== s.replyTo.chat)
      )
        return
      if (hash(sender) !== s.replyOrigin.sender || s.replyOrigin.scope !== this.hub.outbox?.scope()) return
      return this.scheduler.agent(id, binding, job, question, 'Asia/Shanghai', () => {
        ensure(
          mayManage() && !signal.aborted && this.hub.store.sessions.get(s.id)?.job === job,
          '当前私聊已结束',
          409,
        )
      })
    } catch {
      return
    }
  }
  dispatch(task: Schedule) {
    const { s, sender } = this.destination(task.session)
    if (s.job || this.hub.platforms.feishu !== 'online') return
    this.hub.post(s, task.text, 'feishu', undefined, undefined, undefined, {
      id: task.id,
      sender,
      claim: (job) => this.scheduler.claim(task, job),
    })
  }
  finish(id: string, job: string, failed: boolean) {
    this.scheduler.finish(id, job, failed ? 'failed' : 'done')
  }
}
