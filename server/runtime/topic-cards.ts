import type { ApprovalNotice, ApprovalResult } from '../feishu-approvals.ts'
import type { Hub } from '../hub.ts'
import { Records, hash } from '../store.ts'

// Persist only a card address and its final display state. A process restart
// cannot restore a permission grant, an approval token, or the underlying CLI.
type Card = {
  id: string
  scope: string
  request: string
  time: number
  question?: boolean
  result?: ApprovalResult
}

export class TopicCards {
  private rows: Records<Card>
  private hub: Hub
  constructor(hub: Hub) {
    this.hub = hub
    this.rows = new Records(hub.store.db, 'runtime_topic_cards')
  }
  private scope() {
    const sender = this.hub.store.accounts.get('admin')?.ids.feishu
    const app = this.hub.outbox?.scope()
    return app && sender ? hash(JSON.stringify([app, sender])) : undefined
  }
  watch(request: string, question = false): Pick<ApprovalNotice, 'tracked' | 'decided' | 'updated'> {
    const scope = this.scope()
    if (!scope) return {}
    return {
      tracked: (id) => {
        if (scope === this.scope())
          this.rows.put({ id, scope, request, time: Date.now(), question: question || undefined })
      },
      decided: (id, result) => {
        const row = this.rows.get(id)
        if (row?.request === request) this.rows.put({ ...row, result })
      },
      updated: (id) => this.rows.delete(id),
    }
  }
  async reconcile(live: Set<string>) {
    const port = this.hub.topicPort?.('feishu')
    if (!port?.closeCard) return
    for (const card of this.rows.all()) {
      if (this.hub.topicPort?.('feishu') !== port) return
      if (card.scope !== this.scope() || Date.now() - card.time > 86400000) {
        this.rows.delete(card.id)
        continue
      }
      if (live.has(card.request) || !this.rows.get(card.id)) continue
      try {
        await port.closeCard(card.id, card.result ?? (card.question ? 'withdrawn' : 'closed'))
        if (this.hub.topicPort?.('feishu') === port) this.rows.delete(card.id)
      } catch {
        console.warn('飞书旧审批卡未能更新，旧授权已失效')
      }
    }
  }
}
