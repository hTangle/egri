import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import type { Source } from '../shared.ts'
import { appFor } from '../server/app.ts'
import type { Assistant } from '../server/assistant.ts'
import type { Execute } from '../server/runtime/execute.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { Hub } from '../server/hub.ts'
import { feishuMarkdown, replyParts } from '../server/feishu-markdown.ts'
import { feishuMessages } from '../server/feishu-messages.ts'
import { Store, secret, Records } from '../server/store.ts'
import { PlatformStorage, type SavedConnection } from '../server/platform-storage.ts'
import type { Connector } from '../server/platforms.ts'

export async function until(check: () => boolean, ms = 3500) {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) assert.fail('等待私聊派发超时')
    await wait(20)
  }
}

export async function privateFixture(
  personal: Assistant,
  run?: Execute,
  model?: string,
  file?: string | Record<'claude' | 'codex' | 'opencode', string>,
  privateGatewayModel?: string,
) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'egri-dispatch-')))
  const directory = join(home, 'egri-playground')
  mkdirSync(directory)
  const key = secret()
  const texts: string[] = []
  const postAttempts: (string | undefined)[] = []
  const transport: { beforePost?: () => void } = {}
  const posts: { title: string; text: string; uuid?: string }[] = []
  const cards: { id: string; content: string; uuid?: string }[] = []
  const patches: string[] = []
  let session = ''
  async function start() {
    const store = new Store(join(home, 'test.sqlite'), key)
    const hub = new Hub(store)
    hub.personal = personal
    hub.personalRoots = [directory]
    hub.personalMemory = true
    if (!session) {
      const owner = store.accounts.get('admin')!
      owner.ids.feishu = 'owner'
      store.accounts.put(owner)
      const bot = hub.saveBot(owner, {
        id: '',
        name: '助手',
        enabled: true,
        backend: 'personal',
        users: [],
        rules: [],
        skills: [],
        prompt: '',
      })
      if (model) store.bots.put({ ...store.bots.get(bot.id)!, model })
      const s = hub.create(owner, { bot: bot.id })
      s.inbox = 'feishu'
      hub.bind(s, { platform: 'feishu', chat: 'private' })
      session = s.id
      const sealed = new PlatformStorage(home).seal('feishu', { identity: 'local', secret: secret() })
      new Records<SavedConnection>(store.db, 'platform_connections').put({
        id: 'feishu',
        enabled: true,
        bot: bot.id,
        revision: 'test',
        sealed,
      })
    }
    let receive!: Parameters<Connector>[2]
    let status!: Parameters<Connector>[3]
    let click!: ReturnType<typeof feishuMessages>['callbacks']['card.action.trigger']
    const open: Connector = async (_p, _c, consume, change, signal) => {
      receive = consume
      status = change
      status('online')
      const send = feishuMessages(
        {
          async create(req) {
            assert.equal(req!.params.receive_id_type, 'chat_id')
            assert.equal(req!.data.receive_id, 'private')
            const id = 'm' + cards.length
            if (req!.data.msg_type === 'interactive')
              cards.push({ id, content: req!.data.content, uuid: req!.data.uuid })
            else if (req!.data.msg_type === 'post') {
              const { title, content } = JSON.parse(req!.data.content).zh_cn
              assert.equal(content[0][0].tag, 'md')
              postAttempts.push(req!.data.uuid)
              transport.beforePost?.()
              posts.push({ title, text: content[0][0].text, uuid: req!.data.uuid })
              texts.push(title + '\n' + content[0][0].text)
            } else texts.push(JSON.parse(req!.data.content).text)
            return { data: { message_id: id, chat_id: 'private' } }
          },
          async reply() {
            throw Error('不应回复话题')
          },
          async patch(req) {
            patches.push(req!.data.content)
            return { code: 0 }
          },
        },
        signal,
      )
      click = send.callbacks['card.action.trigger']
      delete send.progress
      return send
    }
    const files =
      typeof file === 'object'
        ? file
        : file
          ? { claude: file }
          : { claude: 'claude', codex: 'codex', opencode: 'opencode' }
    const runtime = new Runtime(store, { roots: hub.personalRoots, files, run, privateGatewayModel })
    const app = appFor(hub, { runtime, connections: { directory: home, open } })
    await app.ready()
    await until(() => hub.platforms.feishu === 'online')
    function submit(id: string, text: string, options: Partial<Source> = {}) {
      receive({
        platform: 'feishu',
        sender: 'owner',
        chat: 'private',
        id,
        text,
        group: false,
        mention: false,
        created: Date.now(),
        ...options,
      })
    }
    const decide = (
      index: number,
      decision: 'allow' | 'reject' | number | { agent: string } = 'allow',
      sender = 'owner',
      chat = 'private',
      request = cards[index].uuid,
    ) => {
      const value =
        typeof decision === 'number'
          ? { egriQuestion: request, choice: decision }
          : typeof decision === 'object'
            ? { egriApproval: request, decision: 'switch', agent: decision.agent }
            : { egriApproval: request, decision }
      return click({
        operator: { open_id: sender },
        context: { open_chat_id: chat, open_message_id: cards[index].id },
        action: { tag: 'button', value },
      })
    }
    return {
      app,
      runtime,
      hub,
      store,
      submit,
      decide,
      status,
      close: async () => {
        await app.close()
        store.db.close()
      },
    }
  }
  let live = await start()
  return {
    ...live,
    directory,
    cards,
    texts,
    posts,
    postAttempts,
    transport,
    patches,
    session,
    restart: async () => {
      await live.close()
      live = await start()
      return live
    },
    cleanup: async () => {
      await live.close()
      rmSync(home, { recursive: true, force: true })
    },
  }
}

// One logical report may span multiple transport messages. Check the final
// rendered parts in order as well as the owner's single delivery receipt.
export function checkReport(f: Awaited<ReturnType<typeof privateFixture>>) {
  const leader = f.store.db
    .prepare(
      "SELECT id,json_extract(json,'$.delivery') delivery FROM runtime_private_tasks WHERE json_extract(json,'$.delivery') IS NOT NULL",
    )
    .all()
  assert.equal(leader.length, 1)
  assert.equal(leader[0].delivery, 'sent')
  const item = f.hub.native!.dispatches.history(f.session, String(leader[0].id))[0]
  assert.ok(item.report)
  const pieces = replyParts(item.report)
  assert.deepEqual(
    f.posts.map((p) => p.text),
    pieces.map((chunk) => feishuMarkdown(chunk)[0]),
  )
  assert.ok(f.posts.every((p) => p.uuid && p.title === f.posts[0].title))
  assert.equal(new Set(f.posts.map((p) => p.uuid)).size, pieces.length)
  assert.doesNotMatch(item.report, /【复核-[a-f0-9]/)
  return pieces.length
}
