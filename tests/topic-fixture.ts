// Real Egri HTTP/runtime + SDK request builders, no credentials or network connection to an office app.
import { buffer } from 'node:stream/consumers'
import assert from 'node:assert/strict'
import { EventDispatcher, LoggerLevel } from '@larksuiteoapi/node-sdk'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { Store, secret, key, profile } from '../server/store.ts'
import { Hub } from '../server/hub.ts'
import { Runtime } from '../server/runtime/manager.ts'
import type { Execute } from '../server/runtime/execute.ts'
import { appFor } from '../server/app.ts'
import { fromFeishu, type Connector } from '../server/platforms.ts'
import { feishuMessages } from '../server/feishu-messages.ts'
import type { Source, Snapshot } from '../shared.ts'

export async function topicFixture(run?: Execute, agent: 'claude' | 'codex' | 'opencode' = 'claude') {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'egri-topics-')))
  const token = secret()
  const store = new Store(':memory:', token)
  const roots: { type: string; receiver: string; heading: string; id: string; uuid?: string }[] = []
  const replyIds: string[] = []
  const attempts: (string | undefined)[] = []
  let statusChange: Parameters<Connector>[3]
  let inbound: Parameters<Connector>[2]
  const history: Source[] = []
  const replies: { root: string; text: string; thread?: boolean; title?: string; tag: string }[] = []
  function readPost(data: { msg_type: string; content: string }) {
    if (data.msg_type !== 'post' || Buffer.byteLength(data.content) > 30000)
      throw Error('expected a Feishu rich text post within the size limit')
    const { title, content } = JSON.parse(data.content).zh_cn
    if (content.length !== 1 || content[0].length !== 1) throw Error('expected an isolated paragraph')
    const { text, tag } = content[0][0]
    return { title, tag, text }
  }
  const cards: { root: string; id: string; content: string; thread?: boolean }[] = []
  const patches: { id: string; content: string }[] = []
  const decisions: boolean[] = []
  const events = new EventDispatcher({ loggerLevel: LoggerLevel.fatal })
  const uploaded: Buffer[] = []
  const sentImages: string[] = []
  const main: string[] = []
  const calls: { text: string; native?: string; permission?: string }[] = []
  const admin = profile(store.accounts.get('admin')!)
  admin.ids.feishu = 'ou_owner'
  const flags: {
    wait?: Promise<void>
    waitImage?: Promise<void>
    fail?: boolean
    timeoutAt?: number
    throttleAt?: number
    rejectCard?: boolean | 'format' | 'timeout'
    holdCard?: Promise<void>
  } = {}
  const open: Connector = async (platform, _credentials, _consume, status, signal) => {
    if (platform !== 'feishu') throw Error('unexpected platform')
    statusChange = status
    inbound = _consume
    status('online')
    const deliver = feishuMessages(
      {
        async create(req) {
          if (req!.params.receive_id_type !== 'open_id') {
            main.push(req!.data.content)
            return { data: { message_id: 'normal' } }
          }
          const id = 'om_' + roots.length
          const { title, text } = readPost(req!.data)
          roots.push({
            type: req!.params.receive_id_type,
            receiver: req!.data.receive_id,
            heading: [title, text].filter(Boolean).join('\n'),
            id,
            uuid: req!.data.uuid,
          })
          await flags.wait
          return { data: { message_id: id, chat_id: 'oc_private' } }
        },
        async reply(req) {
          attempts.push(req!.data.uuid)
          if (attempts.length === flags.throttleAt) return { code: 230020 }
          if (attempts.length === flags.timeoutAt) throw Error('timeout')
          if (flags.fail) return { code: 1 }
          const root = req!.path.message_id
          const id = key()
          const thread = req!.data.reply_in_thread
          if (req!.data.msg_type === 'image') {
            assert.equal(thread, true)
            assert.equal(JSON.parse(req!.data.content).image_key, 'img_fixture')
            sentImages.push(root)
          } else if (req!.data.msg_type === 'interactive') {
            if (flags.rejectCard === 'timeout') throw new Error('timeout')
            if (flags.rejectCard === 'format' && req!.data.content.includes('column_set')) {
              throw {
                response: {
                  data: {
                    code: 230099,
                    msg: 'Failed to create card content, ext=ErrCode: 200621; ErrMsg: unknown property: corner_radius, private payload',
                  },
                },
              }
            }
            if (flags.rejectCard === true) return { code: 230099 }
            cards.push({ root, id, thread, content: req!.data.content })
            await flags.holdCard
          } else replies.push({ root, ...readPost(req!.data), thread })
          replyIds.push(id)
          return {
            data: { message_id: id, chat_id: 'oc_private', root_id: root, thread_id: 'omt_' + root },
          }
        },
        async patch(req) {
          patches.push({ id: req!.path.message_id, content: req!.data.content })
          return { code: 0 }
        },
      },
      signal,
      undefined,
      {
        create: async (req) => {
          assert.equal(req?.data.image_type, 'message')
          const bytes = req.data.image
          assert.ok(!Buffer.isBuffer(bytes))
          uploaded.push(await buffer(bytes))
          await flags.waitImage
          return { image_key: 'img_fixture' }
        },
      },
    )
    deliver.readPrivate = async (target, since, until) =>
      history.filter(
        (e) =>
          target.topic &&
          e.threadId === target.topic.threadId &&
          e.root === target.topic.root &&
          e.created! >= since &&
          e.created! <= until &&
          !e.text.trim().startsWith('!'),
      )
    events.unregister('card.action.trigger')
    events.register(deliver.callbacks)
    return deliver
  }
  const click = (
    id: string,
    value: unknown,
    sender = 'ou_owner',
    chat = 'oc_private',
    form?: { name?: string; form_value: unknown },
  ) =>
    events.invoke(
      {
        schema: '2.0',
        header: { event_type: 'card.action.trigger', event_id: key() },
        event: {
          operator: { open_id: sender },
          context: { open_message_id: id, open_chat_id: chat },
          action: { tag: 'button', value, ...form },
        },
      },
      { needCheck: false },
    )
  async function boot() {
    const hub = new Hub(store)
    hub.saveMember(admin, admin)
    const runtime = new Runtime(store, {
      roots: [directory],
      files: { [agent]: agent },
      run:
        run ??
        (async (_, p, out) => {
          calls.push({ text: p.text, native: p.nativeId, permission: p.permission })
          out.native(p.nativeId || 'id-' + key())
          out.delta('a', '草稿')
          out.tool('不应发送')
          if (p.text === '话题提问')
            await new Promise<void>((resolve) =>
              out.question!(
                'choice',
                'AskUserQuestion',
                [
                  {
                    question: '选择提交方式',
                    options: [{ label: '合并' }, { label: '保留' }],
                    multiSelect: false,
                    custom: true,
                  },
                ],
                (answers) => {
                  out.finish('a', answers?.[0].selected[0] === 1 ? '已选择保留' : '未选择保留')
                  resolve()
                },
              ),
            )
          else if (p.text === '审批')
            await new Promise<void>((resolve) =>
              out.ask('x', 'Edit', { file: 'note.txt' }, (allow) => {
                decisions.push(allow)
                resolve()
              }),
            )
          if (p.text !== '话题提问') out.finish('a', '答复 ' + p.text)
          return undefined
        }),
    })
    const app = appFor(hub, {
      runtime,
      secure: false,
      connections: { open, directory, env: { FEISHU_APP_ID: 'dummy', FEISHU_APP_SECRET: secret() } },
    })
    await app.ready()
    await tick()
    const cookies = { egri_native: store.ticket('admin') }
    const snapshot = (await app.inject({ url: '/api/state', cookies })).json() as Snapshot
    const request = (payload: object, session = cookies) =>
      app.inject({ method: 'POST', url: '/api/runtime', cookies: session, payload })
    const create = () =>
      (runtime.request({ op: 'spawn', agent, id: 'local', directory }) as { id: string }).id
    const enable = (id: string) => ({
      op: 'syncTopic',
      id,
      platform: 'feishu',
      sender: admin.ids.feishu,
      revision: snapshot.connections!.feishu.revision,
    })
    const send = async (id: string, text: string) => {
      await runtime.request({ op: 'send', id, text })
      await tick()
    }
    const event = (root: string, text: string, extra: Partial<Source> = {}) => ({
      ...fromFeishu(
        {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
          message: {
            message_id: key(),
            create_time: String(Date.now() + 1),
            chat_id: 'oc_private',
            chat_type: 'p2p',
            message_type: 'text',
            root_id: root,
            thread_id: 'omt_' + root,
            content: JSON.stringify({ text }),
          },
        },
        'bot',
      )!,
      ...extra,
    })
    const receive = async (root: string, text: string, extra: Partial<Source> = {}) => {
      await hub.inbound(event(root, text, extra))
      await tick()
    }
    return { hub, app, runtime, create, enable, request, send, receive, event }
  }
  const active = await boot()
  return {
    ...active,
    directory,
    inbound: (e: Source) => inbound(e),
    history,
    boot,
    admin,
    roots,
    replies,
    replyIds,
    attempts,
    status: (s: Parameters<typeof statusChange>[0]) => statusChange(s),
    click,
    cards,
    patches,
    decisions,
    main,
    uploaded,
    sentImages,
    calls,
    token,
    store,
    flags,
    async close() {
      await active.app.close()
      store.db.close()
      rmSync(directory, { recursive: true, force: true })
    },
  }
}
