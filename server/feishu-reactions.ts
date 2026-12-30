import type { Client } from '@larksuiteoapi/node-sdk'
import type { TurnReaction, ProgressReceipt } from './reply-progress.ts'

export type FeishuReactions = Pick<Client['im']['messageReaction'], 'create' | 'delete'>

// Reactions belong to the incoming message, never the thread root or reply card.
// The SDK may return the reaction ID after the agent has already finished.
export function reactToMessage(
  api: FeishuReactions,
  signal: AbortSignal,
  messageId: string,
  status?: (ok: boolean) => void,
  receipt?: ProgressReceipt,
): TurnReaction {
  let received = false
  let settled = false
  async function add(emoji_type: 'GoGoGo' | 'DONE') {
    if (signal.aborted) return
    const result = await api.create({
      path: { message_id: messageId },
      data: { reaction_type: { emoji_type } },
    })
    const id = !result.code && result.data?.reaction_id
    if (!id) throw Error('未取得表情回复 ID')
    return id
  }
  // A missing scope must not hold up the model or the ordinary reply path.
  const pending = (receipt?.reactionId ? Promise.resolve(receipt.reactionId) : add('GoGoGo'))
    .then((id) => {
      if (id && !receipt?.reactionId) receipt?.save('reactionId', id)
      received = !!id
      return id
    })
    .catch(() => {
      if (!signal.aborted) status?.(false)
      return undefined
    })
  return {
    get received() {
      return received
    },
    settle(canComplete) {
      if (settled) return
      settled = true
      void pending
        .then(async (id) => {
          if (!id || signal.aborted) return
          const path = { message_id: messageId, reaction_id: id }
          const result = await api.delete({ path })
          if (result.code) throw Error('无法移除处理表情')
          if (!signal.aborted && canComplete?.()) {
            await add('DONE')
            if (!signal.aborted) status?.(true)
          }
        })
        .catch(() => {
          if (!signal.aborted) status?.(false)
        })
    },
  }
}
