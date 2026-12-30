import type { TestContext } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { feishuMessages } from '../server/feishu-messages.ts'
import type { FeishuReactions } from '../server/feishu-reactions.ts'
import { Hub } from '../server/hub.ts'
import { Store, profile, secret, key } from '../server/store.ts'
import type { Result, Source } from '../shared.ts'

export function fixture(
  t: TestContext,
  options: { fail?: 'create' | 'patch'; pending?: Promise<void>; reactions?: FeishuReactions } = {},
) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 })
  const store = new Store(':memory:', secret())
  const hub = new Hub(store)
  const owner = profile(store.accounts.get('admin')!)
  owner.ids.feishu = 'owner'
  hub.saveMember(owner, owner)
  let complete!: (result: Result) => void
  const answer = new Promise<Result>((resolve) => {
    complete = resolve
  })
  hub.personal = async (_, signal) => {
    signal.addEventListener('abort', () => complete({ error: 'aborted' }))
    return answer
  }
  const { id } = hub.saveBot(owner, {
    id: '',
    name: '本机助手',
    backend: 'personal',
    users: [],
    rules: [],
    skills: [],
    prompt: '',
    enabled: true,
  })
  hub.platformBots.feishu = id
  const controller = new AbortController()
  const log: { action: string; target: string; body: string }[] = []
  const send = feishuMessages(
    {
      async create(req) {
        const { receive_id, msg_type, content } = req!.data
        log.push({ action: msg_type, target: receive_id, body: content })
        if (msg_type === 'interactive') {
          if (options.fail === 'create') throw Error('card denied')
          await options.pending
        }
        return { data: { message_id: 'card-1' } }
      },
      async patch(req) {
        log.push({ action: 'patch', target: req!.path.message_id, body: req!.data.content })
        return { code: options.fail === 'patch' ? 100 : 0 }
      },
      async reply(req) {
        log.push({
          action: req!.data.reply_in_thread ? 'thread' : 'reply',
          target: req!.path.message_id,
          body: req!.data.content,
        })
        return { data: { message_id: 'card-1' } }
      },
    },
    controller.signal,
    options.reactions,
  )
  hub.send = send
  hub.progressPort = (link) => send.progress?.(link)
  const event = (text: string, fields: Partial<Source> = {}): Source => ({
    text,
    platform: 'feishu',
    chat: 'chat',
    id: key(),
    sender: 'owner',
    group: false,
    mention: false,
    ...fields,
  })
  const advance = async (ms: number) => {
    t.mock.timers.tick(ms)
    await tick()
  }
  const history = () => store.history(store.sessions.all()[0].id)
  t.after(async () => {
    complete({ answer: 'late' })
    await hub.close()
    store.db.close()
  })
  return { hub, owner, store, id, log, event, complete, advance, history, controller, send }
}
