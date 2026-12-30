import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { platforms, directHandlers, platformNames, replyPolicies } from '../shared.ts'
import type { Member, Platform, PlatformConfigs, PlatformConfig, Snapshot } from '../shared.ts'
import { ensure, Problem } from './hub.ts'
import type { Hub } from './hub.ts'
import { TopicInbox } from './runtime/topic-inbox.ts'
import { replyParts } from './feishu-markdown.ts'
import { FeishuInbox } from './feishu-inbox.ts'
import { FeishuOutbox, transient } from './feishu-outbox.ts'
import { Records, hash } from './store.ts'
import { openPlatform } from './platforms.ts'
import type { Connector, Credentials } from './platforms.ts'
import { PlatformStorage, fromEnvironment } from './platform-storage.ts'
import type { SavedConnection } from './platform-storage.ts'

export type ConnectionOptions = { directory: string; env?: NodeJS.ProcessEnv; open?: Connector }
type Live = { controller: AbortController; send?: Awaited<ReturnType<Connector>> }
const field = z.string().trim().min(1).max(2048).regex(/^\S+$/)
const credentials = z.strictObject({ identity: field, secret: field })
const base = { platform: z.enum(platforms), revision: z.string().min(1).max(64) }
const command = z.discriminatedUnion('op', [
  z.strictObject({
    ...base,
    op: z.literal('save'),
    bot: z.string().min(1).max(64).optional(),
    preset: z
      .strictObject({
        backend: z.enum(directHandlers),
        model: z.string().trim().max(124).optional(),
        prompt: z.string().trim().max(6000),
        policy: z.enum(Object.keys(replyPolicies) as (keyof typeof replyPolicies)[]),
      })
      .optional(),
    enabled: z.boolean(),
    credentials: credentials.optional(),
  }),
  z.strictObject({
    ...base,
    platform: z.literal('feishu'),
    op: z.literal('replaceFeishu'),
    confirm: z.literal(true),
    credentials,
  }),
  z.strictObject({ ...base, op: z.literal('bindSelf'), accountId: field.max(128) }),
  z.strictObject({ ...base, op: z.literal('disconnect') }),
  z.strictObject({ ...base, op: z.literal('remove'), confirm: z.literal(true) }),
])

// Only one SDK instance is allowed to receive or send for a platform. The
// generation check also rejects callbacks from a late or reconnecting SDK.
export function registerConnections(
  app: FastifyInstance,
  hub: Hub,
  account: (req: FastifyRequest) => Member,
  options: ConnectionOptions,
) {
  const open = options.open ?? openPlatform
  const storage = new PlatformStorage(options.directory)
  const rows = new Records<SavedConnection>(hub.store.db, 'platform_connections')
  const live = new Map<Platform, Live>()
  const configs = {} as PlatformConfigs
  const secrets = new Map<Platform, Credentials>()
  const owner = (u: Member) => u.enabled && u.role === 'admin' && u.id === 'admin'
  for (const p of platforms) {
    const row = rows.get(p)
    const legacy = !row && fromEnvironment(options.env ?? {}, p)
    const config: PlatformConfig = {
      origin: row?.sealed ? 'page' : legacy ? 'environment' : 'empty',
      enabled: row?.enabled ?? !!legacy,
      bot: row?.bot,
      revision: row?.revision ?? randomUUID(),
    }
    if (row?.sealed) {
      try {
        secrets.set(p, storage.read(p, row.sealed))
      } catch {
        config.unreadable = true
        hub.setPlatform(p, 'error')
      }
    } else if (legacy) secrets.set(p, legacy)
    configs[p] = config
    hub.platformBots[p] = config.bot
  }
  const outbox = (hub.outbox = new FeishuOutbox(
    hub.store,
    () => {
      const config = configs.feishu
      const appId = secrets.get('feishu')?.identity
      if (!appId || !config.enabled) return
      return config.origin === 'environment' ? hash(appId) : config.revision
    },
    () => hub.platforms.feishu === 'online' && !!live.get('feishu')?.send,
  ))
  const inbox = new FeishuInbox(hub)
  const topicInbox = new TopicInbox(hub)
  app.post('/api/recovery/mr', async (req) => {
    ensure(owner(account(req)), '仅限本机所有者', 403)
    const { failed } = z.strictObject({ failed: z.string().regex(/^[a-f0-9]{12}$/) }).parse(req.body)
    const read = live.get('feishu')?.send?.readPrivate
    ensure(read && hub.platforms.feishu === 'online', '请等待飞书恢复连接', 409)
    await inbox.retryReview(failed, read)
    return { ok: true }
  })
  hub.store.db.exec('CREATE TABLE IF NOT EXISTS recovery_log(id TEXT PRIMARY KEY, json TEXT NOT NULL)')
  app.get('/api/recovery', async (req) => {
    ensure(owner(account(req)), '仅限本机所有者', 403)
    const log = hub.store.db
      .prepare('SELECT json FROM recovery_log ORDER BY rowid DESC LIMIT 10')
      .all()
      .map((r) => JSON.parse(String(r.json)))
    return {
      log,
      entries: [...inbox.reviews(), ...topicInbox.reviews()].slice(0, 100),
      pending: outbox
        .pending()
        .filter((p) => p.kind !== 'reply' || (p.owner === 'admin' && !p.to.group))
        .map((p) => ({ kind: p.kind, time: p.created, part: p.part, failures: p.failures })),
    }
  })
  app.post('/api/recovery', async (req) => {
    ensure(owner(account(req)), '仅限本机所有者', 403)
    const action = z.strictObject({ key: z.string().uuid(), allow: z.boolean() }).parse(req.body)
    if (action.allow) {
      ensure(hub.platforms.feishu === 'online', '请等待飞书恢复连接', 409)
      const row = [...inbox.reviews(), ...topicInbox.reviews()].find(
        (r) => typeof r !== 'string' && r.key === action.key,
      )
      if (row && typeof row !== 'string' && row.images) hub.store.images.checkCount(row.images)
    }
    ensure(
      inbox.reviews(action).length || topicInbox.reviews(action).length,
      '记录已处理、授权变化或已过期',
      409,
    )
    return { ok: true }
  })
  function platformState(p: Platform, slot: Live, state: 'online' | 'connecting' | 'error') {
    hub.setPlatform(p, state)
    if (state === 'online') {
      inbox.online(slot.send?.readPrivate, slot.send?.readQuote)
      hub.native?.connected()
      topicInbox.online(slot.send?.readPrivate)
    } else {
      inbox.offline()
      topicInbox.offline()
    }
  }
  const reconnect = new Map<Platform, NodeJS.Timeout>()
  function stop(p: Platform) {
    clearTimeout(reconnect.get(p))
    reconnect.delete(p)
    const prior = live.get(p)
    inbox.offline()
    topicInbox.offline()
    live.delete(p)
    prior?.controller.abort()
    hub.setPlatform(p, 'offline')
  }
  function receiver(p: Platform, slot: Live): Parameters<Connector>[2] {
    const current = () => live.get(p) === slot
    return (event) => {
      if (!current() || event.platform !== p || topicInbox.receive(event) || inbox.receive(event)) return
      void hub.inbound(event, current).catch(() => {
        if (current()) hub.setPlatform(p, 'error')
      })
    }
  }
  // The old bot stays active during verification. Only a committed slot can
  // receive messages or publish connection status.
  let verifying = false
  async function verifyFeishu(next: Credentials): Promise<Live> {
    ensure(!verifying, '正在验证飞书应用，请稍候', 409)
    verifying = true
    const slot: Live = { controller: new AbortController() }
    let online = false
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await new Promise<void>((resolve, reject) => {
        timer = setTimeout(reject, 20000)
        const connect = open(
          'feishu',
          next,
          receiver('feishu', slot),
          (state) => {
            online = state === 'online'
            if (live.get('feishu') === slot) platformState('feishu', slot, state)
            else if (state === 'error') reject()
            else if (online && slot.send) resolve()
          },
          slot.controller.signal,
        )
        void connect.then(
          (send) => {
            slot.send = send
            if (online) resolve()
          },
          () => reject(),
        )
      })
      if (!online) throw new Error()
      return slot
    } catch {
      slot.controller.abort()
      throw new Problem(
        '未能连接新飞书应用。请检查 App ID、App Secret、机器人能力和网络。原接入已保留。',
        409,
      )
    } finally {
      clearTimeout(timer)
      verifying = false
    }
  }
  function start(p: Platform, attempt = 0) {
    const credentials = secrets.get(p)
    if (!credentials || !configs[p].enabled) return
    const slot: Live = { controller: new AbortController() }
    live.set(p, slot)
    const current = () => live.get(p) === slot
    let ready = false
    const timer = setTimeout(() => {
      if (current() && hub.platforms[p] === 'connecting') hub.setPlatform(p, 'error')
    }, 30000)
    timer.unref()
    slot.controller.signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
    hub.setPlatform(p, 'connecting')
    const status = (s: 'online' | 'connecting' | 'error') => {
      if (!current()) return
      ready = s === 'online'
      if (ready && !slot.send) return
      if (ready) clearTimeout(timer)
      platformState(p, slot, s)
    }
    void Promise.resolve()
      .then(() => {
        slot.controller.signal.throwIfAborted()
        return open(p, credentials, receiver(p, slot), status, slot.controller.signal)
      })
      .then((send) => {
        if (!current()) return
        slot.send = send
        if (ready) status('online')
      })
      .catch((error) => {
        if (!current()) return
        stop(p)
        hub.setPlatform(p, 'error')
        if (transient(error) && attempt < 5) {
          const retry = setTimeout(
            () => {
              reconnect.delete(p)
              start(p, attempt + 1)
            },
            1000 * 2 ** attempt,
          )
          retry.unref()
          reconnect.set(p, retry)
        }
      })
  }
  hub.readImages = (attachment, signal) => {
    const reader = live.get('feishu')?.send?.readImages
    if (!reader) throw new Problem('当前连接无法读取飞书图片')
    return reader(attachment, signal)
  }
  hub.readGroup = (e, signal, proactive, summary, excerpt) => {
    const reader = live.get('feishu')?.send?.readGroup
    if (!reader) throw Error('当前连接无法读取群消息')
    return reader(e, signal, proactive, summary, excerpt)
  }
  hub.topicPort = (p, revision) => {
    if (revision !== undefined && revision !== configs[p].revision) return
    if (hub.platforms[p] === 'online') return live.get(p)?.send?.topic
  }
  hub.progressPort = (link, receipt) => {
    const p = link.platform
    const slot = live.get(p)
    return slot?.send?.progress?.(
      link,
      (ok) => {
        const failed = ok ? undefined : true
        if (live.get(p) !== slot || configs[p].reactionFailed === failed) return
        configs[p].reactionFailed = failed
        hub.changed()
      },
      receipt,
    )
  }
  hub.send = async (link, text, uuid, reply) => {
    const slot = live.get(link.platform)
    if (!slot?.send) throw Error('未连接')
    if (uuid) return slot.send(link, text, uuid, reply)
    const parts = reply?.markdown ? replyParts(text) : (text.match(/[\s\S]{1,3000}/gu) ?? [])
    for (const part of parts) {
      if (live.get(link.platform) !== slot) throw Error('连接已变化')
      await slot.send(link, part, undefined, reply)
    }
  }
  app.addHook('onReady', async () => {
    for (const p of platforms) start(p)
    for (const job of outbox.pending()) {
      if (job.kind === 'topic') {
        if (!hub.native?.recover(job)) outbox.finish(job, 'skipped')
      } else if (job.kind === 'reply') hub.recoverReply(job)
    }
  })
  app.addHook('onClose', async () => {
    outbox.close()
    for (const p of platforms) stop(p)
  })
  app.post('/api/platform', async (req) => {
    const user = account(req)
    ensure(owner(user), '仅工作台所有者可以管理平台接入', 403)
    const input = command.parse(req.body)
    const p = input.platform
    const prior = configs[p]
    ensure(prior.revision === input.revision, '配置已变化，请关闭后重新打开', 409)
    if (input.op === 'bindSelf') {
      ensure(prior.origin !== 'empty', '请先接入平台机器人', 409)
      ensure(!user.ids[p], '已绑定，请在成员权限中管理账号', 409)
      hub.saveMember(user, { ...user, ids: { ...user.ids, [p]: input.accountId } })
      return { ok: true }
    }
    if (input.op === 'remove') ensure(prior.origin !== 'empty', '该平台尚未接入', 409)
    const revision = randomUUID()
    const previous = secrets.get(p)
    const row: SavedConnection = { id: p, revision, enabled: false }
    let next: Credentials | undefined
    if (input.op !== 'remove') {
      if (input.op === 'replaceFeishu') {
        ensure(previous, '请先接入飞书应用', 409)
        ensure(
          previous.identity !== input.credentials.identity,
          'App ID 与当前应用相同，请返回管理页更新 App Secret',
          409,
        )
        next = input.credentials
        row.bot = prior.bot
        row.enabled = true
      } else if (input.op === 'save') {
        ensure(!!input.bot !== !!input.preset, '请选择一种消息处理方式')
        if (input.bot) {
          const profile = hub.store.bots.get(input.bot)
          ensure(profile?.enabled, '请选择已启用的智能体')
          row.bot = profile.id
        }
        if (input.preset) {
          const { backend } = input.preset
          ensure(
            backend === 'personal' ? hub.personal : backend === 'model' ? hub.model : hub.workers.bot,
            '所选 Agent 当前不可用，请重新选择',
            409,
          )
        }
        next = input.credentials ?? previous
        ensure(next, '请填写完整的应用凭据')
        ensure(!prior.unreadable, '原有配置无法读取，请恢复平台密钥或移除旧配置', 409)
        // Channel identities and private development links belong to one app.
        if (previous)
          ensure(
            previous.identity === next.identity,
            'App ID 已改变，请点击「更换飞书应用」确认切换。',
            409,
          )
        row.enabled = input.enabled
      } else {
        ensure(previous, '未找到可用的平台配置', 409)
        next = previous
        row.bot = prior.bot
      }
      row.sealed = storage.seal(p, next)
    }
    const replacement = input.op === 'replaceFeishu' ? await verifyFeishu(input.credentials) : undefined
    try {
      if (replacement) {
        ensure(owner(account(req)), '仅工作台所有者可以管理平台接入', 403)
        ensure(configs[p] === prior, '飞书配置已变化，请重新打开后确认', 409)
      }
      hub.store.transaction(() => {
        // A direct selection uses the existing isolated agent execution path.
        // Persist its editable instructions and the application route together.
        if (input.op === 'save' && input.preset) {
          row.bot = hub.saveBot(user, {
            ...input.preset,
            id: '',
            enabled: true,
            name: platformNames[p] + '消息处理',
            users: [],
            skills: [],
            rules: [],
          }).id
        }
        rows.put(row)
        inbox.reset()
        topicInbox.reset()
        if (!row.enabled) hub.native?.dispatches.revoke()
        hub.changePlatform(p, row.bot, input.op === 'remove' || !!replacement)
      })
    } catch (error) {
      replacement?.controller.abort()
      throw error
    }
    stop(p)
    if (next) secrets.set(p, next)
    else secrets.delete(p)
    configs[p] = { revision, origin: next ? 'page' : 'empty', enabled: row.enabled, bot: row.bot }
    hub.platformBots[p] = row.bot
    outbox.wake()
    hub.changed()
    if (replacement) {
      live.set(p, replacement)
      platformState(p, replacement, 'online')
    } else if (row.enabled) start(p)
    return { ok: true }
  })
  return (user: Member, state: Snapshot) => {
    if (owner(user)) state.connections = configs
  }
}
