import { validTimeouts, type TimeoutSettings } from '../timeouts.ts'
import { networkSchema, localServers, probeServer } from './assistant-mcp.ts'
import { assistantHost } from './assistant-config.ts'
import { loginToken } from './startup.ts'
import { activityCommand, webActivity } from './agent-activity.ts'
import { registerWorkApi } from './work-api.ts'
import { addWork, routeKey } from './work.ts'
import { registerOperations } from './operations.ts'
import { tokenReport, tokenQuery } from './usage/report.ts'
import { registerAgentMemory } from './agent-memory-api.ts'
import { registerBotModels } from './bot-models.ts'
import { registerImages } from './image-api.ts'
import { imageIds } from './images.ts'
import { registerPreviewShares } from './runtime/preview-shares.ts'
import { nativeOwner, registerRuntime } from './runtime/http.ts'
import { PrivateEgri } from './runtime/private.ts'
import { validReview } from './group-assistant.ts'
import { registerConnections } from './connections.ts'
import type { ConnectionOptions } from './connections.ts'
import { registerTeam } from './team-api.ts'
import { registerBotActions } from './bot-actions.ts'
import { registerCode } from './code/routes.ts'
import { repositoryEdit } from './code/sharing.ts'
import type { Runtime } from './runtime/manager.ts'
import Fastify from 'fastify'
import cookies from '@fastify/cookie'
import files from '@fastify/static'
import rateLimit from '@fastify/rate-limit'
import { z } from 'zod'
import { resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { existsSync, readFileSync } from 'node:fs'
import {
  validAssistantLimits,
  platforms,
  isPlatform,
  agents,
  roles,
  activityNames,
  groupHistoryLimits,
  replyPolicies,
  replyNames,
  effortNames,
  modelPattern,
} from '../shared.ts'
import type { Effort, Level } from '../shared.ts'
import { hash, key } from './store.ts'
import { operation } from './bridge.ts'
import { registerEvents } from './bridge-events.ts'
import { allowed, ensure, Problem } from './hub.ts'
import type { Hub, Kind } from './hub.ts'
import type { FastifyRequest } from 'fastify'

const platform = z.enum(platforms)
const short = z.string().trim().min(1).max(90)
const id = z.string().max(64)
const agent = z.enum(Object.keys(agents) as (keyof typeof agents)[])
const botModel = z
  .strictObject({
    backend: z.enum(['personal', 'model', 'claude']),
    id: z.string().trim().max(124),
  })
  .optional()
const settings = z
  .strictObject({
    model: z.string().trim().max(124),
    effort: z.enum(Object.keys(effortNames) as Effort[]),
    mode: z.enum(['edit', 'review']),
    instructions: z.string().trim().max(4000),
  })
  .partial()
  .optional()
const catalog = z.partialRecord(
  agent,
  z
    .array(
      z.object({
        id: z.string().regex(modelPattern),
        efforts: z
          .array(z.enum(Object.keys(effortNames).filter((k) => k !== 'default') as Level[]))
          .max(10),
      }),
    )
    .max(100),
)
import { grants, remoteAccess } from './permissions.ts'
const member = z.object({
  ...grants,
  id,
  name: short,
  enabled: z.boolean(),
  role: z.enum(Object.keys(roles) as (keyof typeof roles)[]),
  ids: z.partialRecord(platform, z.string().trim().max(128)),
})
const groupPolicy = z.object({
  activity: z.enum(Object.keys(activityNames) as (keyof typeof activityNames)[]),
  keywords: z.string().trim().max(300).optional(),
  groupContext: z.boolean().optional(),
  summaryDays: z.int().min(1).max(groupHistoryLimits.days).optional(),
  summaryLimit: z.int().min(1).max(groupHistoryLimits.messages).optional(),
  memory: z.boolean().optional(),
  participation: z.enum(['off', 'low', 'medium', 'high']).optional(),
  cooldown: z.int().min(0).max(86400).optional(),
  reply: z.enum(Object.keys(replyNames) as (keyof typeof replyNames)[]),
})
const bot = z.object({
  localTeam: z.literal(true).optional(),
  id,
  name: short,
  enabled: z.boolean(),
  avatar: z
    .string()
    .trim()
    .max(16)
    .regex(/^[\p{L}\p{N}\p{Extended_Pictographic}\u200d\ufe0f\p{Emoji_Modifier}]{1,8}$/u)
    .optional(),
  context: z.enum(['current', 'short', 'standard']).optional(),
  prompt: z.string().max(6000),
  persona: z
    .strictObject({
      private: z.string().trim().max(1600).optional(),
      group: z.string().trim().max(1600).optional(),
    })
    .optional(),
  privateTools: z.boolean().optional(),
  assistantNetwork: networkSchema.optional(),
  assistantTools: z
    .strictObject({
      bash: z.boolean(),
      skills: z.boolean(),
      environment: z.boolean(),
      dispatch: z.boolean(),
      schedules: z.boolean(),
    })
    .optional(),
  assistantLimits: z
    .strictObject({
      groupChars: z.int().optional(),
      searchMessages: z.int().optional(),
      groupLineChars: z.int().optional(),
      webSeconds: z.int().min(10).max(7200).optional(), // old configuration snapshots
      idleMinutes: z.int().optional(),
      bashSeconds: z.int(),
      toolChars: z.int(),
      historyChars: z.int(),
      historyMessages: z.int(),
    })
    .refine(validAssistantLimits)
    .optional(),
  privateMemory: z.enum(['auto', 'manual', 'off']).optional(),
  backend: z.enum(['model', 'faq', 'claude', 'personal']),
  model: z.string().trim().max(124).optional(),
  policy: z.enum(Object.keys(replyPolicies) as (keyof typeof replyPolicies)[]).optional(),
  users: z.array(id).max(1000),
  skills: z.array(z.object({ name: short, content: z.string().trim().min(1).max(6000) })).max(16),
  defaultGroupRule: groupPolicy.strict().optional(),
  rules: z.array(groupPolicy.extend({ platform, chat: z.string().trim().min(1).max(160) })).max(200),
})
const address = z.object({ session: id, id })
const result = z.object({
  // Independent workers may propose only memory or presentation, never a task.
  assistantCalls: z
    .object({
      egri_memory: z.record(z.string(), z.unknown()).optional(),
      egri_reply: z.record(z.string(), z.unknown()).optional(),
    })
    .optional()
    .catch(undefined),
  failure: z.enum(['assistantIdle', 'configuredIdle']).optional().catch(undefined),
  usage: z
    .object({
      input: z.int().nonnegative().optional(),
      output: z.int().nonnegative().optional(),
      cacheRead: z.int().nonnegative().optional(),
      cacheWrite: z.int().nonnegative().optional(),
      usd: z.number().nonnegative().optional(),
      retries: z.int().nonnegative().optional(),
    })
    .optional(),
  answer: z.string().max(300000).optional(),
  error: z.string().max(500).optional(),
  resume: z
    .string()
    .regex(/^[\w-]{1,128}$/)
    .optional(),
  branch: z.string().max(512).optional(),
  changes: z
    .array(
      z.object({ path: z.string(), added: z.number(), removed: z.number(), patch: z.string().max(12000) }),
    )
    .max(24)
    .optional(),
})

export function appFor(
  hub: Hub,
  config: {
    dev?: string
    bot?: string
    secure?: boolean
    runtime?: Runtime
    devices?: { directory: import('./devices/directory.ts').Directory; port: number }
    connections?: ConnectionOptions
  } = {},
) {
  const app = Fastify({ bodyLimit: 2500000, logger: false })
  app.addHook('onClose', () => hub.close())
  app.register(cookies)
  app.register(rateLimit, { global: false })
  const dist = resolve('dist')
  const index = resolve(dist, 'index.html')
  const uiVersion = existsSync(index)
    ? readFileSync(index, 'utf8').match(/<meta name="egri-ui" content="([a-f0-9]{20})"/)?.[1]
    : undefined
  if (existsSync(dist)) {
    app.register(files, {
      root: dist,
      setHeaders(res, path) {
        if (path === index) res.header('Cache-Control', 'no-store')
      },
    })
  }
  app.addHook('onRequest', async (req, res) => {
    res.header('X-Content-Type-Options', 'nosniff')
    res.header('Referrer-Policy', 'no-referrer')
    res.header(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; frame-src 'self'",
    )
    if (req.url.startsWith('/api') || req.url.startsWith('/worker')) {
      res.header('Cache-Control', 'no-store')
      if (req.method === 'POST')
        ensure(req.headers['content-type']?.split(';')[0] === 'application/json', '需要 JSON', 415)
    }
  })
  app.setErrorHandler((e: Error & { statusCode?: number }, req, res) => {
    if (e instanceof z.ZodError) return res.code(400).send({ error: '请检查输入内容和长度' })
    if (e instanceof Problem) {
      if (config.runtime && e.statusCode === 401)
        return res.code(401).send({ error: e.message, runtime: true })
      return res.code(e.statusCode).send({ error: e.message })
    }
    if (e.statusCode === 429) return res.code(429).send({ error: '请求过于频繁，请稍后重试' })
    console.error(req.routeOptions.url, e.name)
    return res.code(e.statusCode || 500).send({ error: '请求处理失败' })
  })
  const cookieName = config.runtime ? 'egri_native' : 'egri'
  const account = (req: FastifyRequest) => {
    const u = hub.demo ? hub.store.accounts.get('admin') : hub.store.user(req.cookies[cookieName] ?? '')
    ensure(u?.enabled, '请登录', 401)
    return u
  }
  registerImages(app, hub, account, config.runtime)
  app.get('/api/usage', async (req) => {
    ensure(!hub.demo && nativeOwner(account(req)), '仅工作台所有者可查看 Token 统计', 403)
    return tokenReport(hub.store.db, tokenQuery.parse(req.query))
  })
  registerBotModels(app, hub, account)
  const worker = (req: FastifyRequest): Kind => {
    const token = req.headers.authorization
    ensure(!hub.demo && token, '未授权', 403)
    if (config.dev && token === 'Bearer ' + config.dev) return 'dev'
    if (config.bot && token === 'Bearer ' + config.bot) return 'bot'
    throw new Problem('未授权', 403)
  }
  app.get('/health', async () => ({ ok: true }))
  app.post(
    '/api/login',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (req, res) => {
      const { token } = z.object({ token: loginToken }).parse(req.body)
      const u = hub.store.accounts.all().find((u) => u.digest === hash(token) && u.enabled)
      ensure(u, '访问密钥无效或账号已停用', 401)
      hub.changed()
      res.setCookie(cookieName, hub.store.ticket(u.id), {
        path: '/',
        httpOnly: true,
        sameSite: 'strict',
        secure: config.secure,
        maxAge: 604800,
      })
      return { ok: true }
    },
  )
  app.post('/api/logout', async (req, res) => {
    hub.store.logout(req.cookies[cookieName] ?? '')
    hub.changed()
    res.clearCookie(cookieName, { path: '/' })
    return { ok: true }
  })
  const includeConnections =
    !hub.demo && config.connections ? registerConnections(app, hub, account, config.connections) : undefined
  app.get('/api/platform-history', async (req) => {
    const user = account(req)
    const query = z
      .object({
        page: z.coerce.number().int().min(0).max(100000).default(0),
        platform: platform.optional(),
      })
      .parse(req.query)
    const bots = hub.store.bots
      .all()
      .filter((b) => allowed(user, b))
      .map((b) => b.id)
    return hub.store.sessions.platformPage(user.id, bots, query.page, query.platform)
  })
  app.get('/api/state', async (req, res) => {
    const user = account(req)
    if (uiVersion) res.header('X-Egri-UI', uiVersion)
    const query = z.object({ id: id.optional(), revision: id.optional() }).parse(req.query)
    if (query.revision === hub.revision) return { unchanged: true }
    const state = hub.view(user, query.id)
    if (config.runtime && nativeOwner(user)) {
      state.runtime = true
      if (!hub.demo) state.timeouts = hub.store.timeouts
      state.repositoryAccess = hub.sharing?.snapshot()
      state.groupPending = hub.platformBots.feishu ? hub.store.groupPending(hub.platformBots.feishu) : 0
    }
    includeConnections?.(user, state)
    return state
  })
  if (config.runtime) {
    const runtime = config.runtime
    app.post('/api/timeouts', async (req) => {
      ensure(!hub.demo && nativeOwner(account(req)), '仅工作台所有者可修改超时设置', 403)
      const policy = z.custom<TimeoutSettings>(validTimeouts, '超时设置不完整或超出范围')
      const { previous, next } = z.strictObject({ previous: policy, next: policy }).parse(req.body)
      hub.store.transaction(() => {
        ensure(isDeepStrictEqual(previous, hub.store.timeouts), '超时设置已更新，请重新打开设置后再试', 409)
        const owner = hub.store.accounts.get('admin')!
        hub.store.accounts.put({ ...owner, timeouts: next })
      })
      hub.changed()
      return { ok: true }
    })
    app.get('/api/group-memories', async (req) => {
      ensure(nativeOwner(account(req)), '仅工作台所有者可查看群记忆', 403)
      const bot = hub.platformBots.feishu
      const { page } = z
        .object({ page: z.coerce.number().int().min(0).max(1000000000).default(0) })
        .parse(req.query)
      const items = bot ? hub.store.notebook.list(bot, page * 50, 51) : []
      return { bot, items: items.slice(0, 50), page, more: items.length > 50 }
    })
    app.post('/api/group-forget', async (req) => {
      ensure(nativeOwner(account(req)), '仅工作台所有者可删除群记忆', 403)
      const input = z.strictObject({ bot: id, id: z.string().length(64) }).parse(req.body)
      ensure(hub.platformBots.feishu === input.bot, '飞书接入已变化', 409)
      const chat = hub.store.notebook.delete(input.bot, input.id)
      ensure(chat, '该记忆已删除', 409)
      hub.groups.cancel(input.bot, (c) => c === chat)
      hub.changed()
      return { ok: true }
    })
    app.get('/api/group-requests', async (req) => {
      ensure(nativeOwner(account(req)), '仅工作台所有者可审核', 403)
      const items = hub.store.groupRequests
        .all()
        .filter((row) => validReview(hub, row))
        .sort((a, b) => b.created - a.created)
      return { items }
    })
    app.post('/api/group-decision', async (req) => {
      ensure(nativeOwner(account(req)), '仅工作台所有者可审核', 403)
      const input = z
        .discriminatedUnion('action', [
          z.strictObject({ id, action: z.literal('reject') }),
          z.strictObject({
            id,
            action: z.literal('draft'),
            target: z.string().uuid(),
            text: z.string().trim().min(1).max(32000).optional(),
          }),
        ])
        .parse(req.body)
      const row = hub.store.groupRequests.get(input.id)
      ensure(row && validReview(hub, row), '申请已失效或已处理', 409)
      if (input.action === 'draft') {
        const target = runtime.detail(input.target).session
        ensure(
          target.active && !target.archived && !target.local && !target.links.length,
          '只能转到未关联办公平台的开发会话',
          403,
        )
      }
      hub.store.transaction(() => {
        if (input.action === 'draft') {
          const previous = hub.store.reviewDrafts.get(input.target)
          ensure(!previous, '开发草稿已变化，请重新核对', 409)
          const ref = addWork(hub.store, {
            target: input.target,
            group: row.id,
            bot: row.bot,
            route: routeKey({ links: [] }),
          })
          hub.store.reviewDrafts.put({
            work: [ref],
            id: input.target,
            revision: key(),
            text: input.text ?? row.question,
          })
        }
        hub.store.groupRequests.delete(row.id)
      })
      if (input.action === 'draft') runtime.refresh(input.target)
      hub.changed()
      return { ok: true }
    })
    const routing = new PrivateEgri(hub, config.runtime)
    hub.native = routing
    config.runtime.channels = routing
    app.get('/api/assistant-mcp', async (req) => {
      ensure(nativeOwner(account(req)) && !hub.demo, '仅限本机管理员', 403)
      return Array.from(localServers().values(), ({ id, revision }) => ({ id, revision }))
    })
    app.post('/api/assistant-mcp', async (req) => {
      ensure(nativeOwner(account(req)) && !hub.demo, '仅限本机管理员', 403)
      const { id, revision } = z
        .strictObject({ id: z.string().max(128), revision: z.string().length(64) })
        .parse(req.body)
      const server = localServers().get(id)
      ensure(server && server.revision === revision, '配置已变化，请重新检测', 409)
      try {
        return await probeServer(server)
      } catch {
        throw new Problem('无法读取 MCP 工具，请检查服务配置和登录状态', 502)
      }
    })
    app.get('/api/assistant-capabilities', async (req) => {
      ensure(nativeOwner(account(req)) && !hub.demo, '仅限本机管理员', 403)
      const targets = runtime.privateTargets()
      const { bot: botId } = z.object({ bot: z.string().min(1).max(128).optional() }).parse(req.query)
      const status = await assistantHost(hub, targets.agents, targets.gatewayModel, botId)
      ensure(nativeOwner(account(req)), '仅限本机管理员', 403)
      return status
    })
    registerRuntime(app, config.runtime, account, hub.store, config.devices)
    if (!hub.demo)
      registerPreviewShares(app, runtime, hub.store, (req) =>
        ensure(nativeOwner(account(req)), '仅限本机管理员', 403),
      )
    registerOperations(app, hub, config.runtime, account)
    registerWorkApi(app, hub, config.runtime, account)
    registerCode(app, hub, config.runtime, account)
  } else {
    registerEvents(app, hub)
    app.post('/api/bridge', async (req) => {
      const remote = hub.remote(account(req))
      ensure(remote, '无权使用远端', 403)
      const action = operation.parse(req.body)
      const check = () => {
        const current = account(req)
        ensure(hub.remote(current) === remote && remoteAccess(current, action), '没有该远程操作权限', 403)
      }
      check()
      const response = await remote.run(action, check)
      check()
      return response
    })
  }
  app.get('/api/access-history', async (req) => {
    ensure(account(req).role === 'admin', '仅管理员可操作', 403)
    const rows = hub.store.db
      .prepare("SELECT json FROM team_events WHERE bot='' ORDER BY seq DESC LIMIT 50")
      .all()
    return { items: rows.map((r) => JSON.parse(String(r.json))) }
  })
  app.post('/api/member', async (req) => {
    const input = z.object({ member, rotate: z.boolean().optional() }).parse(req.body)
    const actor = account(req)
    ensure(actor.role === 'admin', '仅管理员可操作', 403)
    ensure(
      hub.store.accounts.get(input.member.id)?.grantVersion === input.member.grantVersion,
      '成员权限已变更，请刷新后重试',
      409,
    )
    return hub.saveMember(actor, input.member, input.rotate)
  })
  registerBotActions(app, hub, account)
  registerTeam(app, hub, account)
  registerAgentMemory(app, hub, account)
  const botEdit = bot.extend({
    repositoryEdit: repositoryEdit.extend({ epoch: z.string().min(1).max(64) }).optional(),
    previousTeam: bot.shape.localTeam,
    previousUsers: bot.shape.users.optional(),
    previousTools: bot.shape.privateTools,
    previousNetwork: bot.shape.assistantNetwork,
    previousAssistantTools: bot.shape.assistantTools,
    previousLimits: bot.shape.assistantLimits,
    previousContext: bot.shape.context,
    previousAvatar: bot.shape.avatar,
    previousModel: bot.shape.model,
    previousPersona: bot.shape.persona,
    previousMemory: bot.shape.privateMemory,
    previousRules: bot.shape.rules.optional(),
    previousDefaultGroupRule: bot.shape.defaultGroupRule,
  })
  app.post('/api/bot', async (req) => {
    const {
      repositoryEdit: access,
      previousRules,
      previousUsers,
      previousTeam,
      previousDefaultGroupRule,
      previousTools,
      previousNetwork,
      previousAssistantTools,
      previousLimits,
      previousContext,
      previousAvatar,
      previousModel,
      previousPersona,
      previousMemory,
      ...edit
    } = botEdit.parse(req.body)
    let saveAccess: ((saveBot: () => { id: string }) => { id: string }) | undefined
    if (access) {
      ensure(
        nativeOwner(account(req)) && hub.sharing && edit.backend === 'personal',
        '仅工作台所有者可配置个人助手仓库',
        403,
      )
      saveAccess = await hub.sharing.prepare(edit.id, access, access.epoch)
    }
    const user = account(req)
    // A Feishu command can update the rules before the next browser refresh.
    if (edit.id && user.role === 'admin') {
      const current = hub.store.bots.get(edit.id)
      if (current && (current.backend !== 'personal' || nativeOwner(user))) {
        ensure(
          previousTeam === current.localTeam &&
            (!previousUsers || isDeepStrictEqual(current.users, previousUsers)) &&
            previousTools === current.privateTools &&
            isDeepStrictEqual(previousAssistantTools, current.assistantTools) &&
            isDeepStrictEqual(previousNetwork, current.assistantNetwork) &&
            isDeepStrictEqual(previousLimits, current.assistantLimits) &&
            previousContext === current.context &&
            previousAvatar === current.avatar,
          '工具权限、咨询上下文或头像已更新，请重新打开',
          409,
        )
        ensure(
          isDeepStrictEqual(previousPersona, current.persona) && previousMemory === current.privateMemory,
          '智能体人格或记忆设置已更新，请重新打开',
          409,
        )
        ensure(
          (previousModel || '') === (current.model || ''),
          '智能体默认模型已更新，请关闭后重新打开',
          409,
        )
        ensure(
          isDeepStrictEqual(previousDefaultGroupRule, current.defaultGroupRule) &&
            ((current.backend !== 'personal' && !previousRules) ||
              isDeepStrictEqual(
                previousRules,
                current.rules.filter((r) => isPlatform(r.platform)),
              )),
          '群规则已更新，请关闭后重新打开',
          409,
        )
      }
    }
    if (edit.backend !== 'personal') {
      const saved = hub.store.bots.get(edit.id)
      ensure(isDeepStrictEqual(saved?.skills ?? [], edit.skills), '团队技能请在团队资料中管理', 403)
    }
    if (!saveAccess) return hub.saveBot(user, edit)
    ensure(nativeOwner(user), '仓库授权已变化', 403)
    return saveAccess(() => hub.saveBot(user, edit))
  })
  app.post('/api/create', async (req) => {
    const input = z
      .object({
        agent: agent.optional(),
        settings,
        project: short.optional(),
        bot: short.optional(),
        botModel,
        title: short.optional(),
      })
      .parse(req.body)
    return { id: hub.create(account(req), input).id }
  })
  app.post('/api/update', async (req) => {
    const edit = z
      .object({
        id,
        title: short.optional(),
        archived: z.boolean().optional(),
        settings,
        botModel,
        unlink: platform.optional(),
      })
      .parse(req.body)
    hub.update(hub.get(account(req), edit.id), edit)
    return { ok: true }
  })
  app.post('/api/message', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
    const {
      id: sessionId,
      imageIds: pictures,
      body,
      codeVersion,
    } = z
      .object({
        id,
        imageIds,
        body: z.string().trim().min(1).max(32000),
        codeVersion: z.string().max(64).optional(),
      })
      .parse(req.body)
    const user = account(req)
    const session = hub.get(user, sessionId)
    if (session.bot && activityCommand(body)) {
      const privateReply = !pictures?.length && webActivity(hub, user, session)
      ensure(privateReply, '该对话不支持此操作', 403)
      return { ok: true, privateReply }
    }
    ensure(session.codeVersion === codeVersion, '项目授权已变化，请刷新后再发送', 409)
    hub.post(session, body, 'web', undefined, undefined, pictures)
    const privateQuestion =
      session.bot &&
      nativeOwner(user) &&
      !session.links.length &&
      hub.store.bots.get(session.bot)?.backend === 'personal'
        ? hub.store.history(session.id, 1)[0]?.id
        : undefined
    return { ok: true, privateQuestion }
  })
  // A semantic activity reply arrives asynchronously. Only the originating
  // composer asks for this short-lived report. It never enters a snapshot.
  app.post('/api/activity', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
    const input = z.object({ id, question: id }).parse(req.body)
    const user = account(req)
    const session = hub.get(user, input.id)
    const [question, receipt] = hub.store.history(session.id, 2)
    ensure(
      question?.source === 'web' &&
        question.id === input.question &&
        receipt?.ownerActivity &&
        Date.now() - receipt.time < 60000,
      '活动查询已失效',
      403,
    )
    const privateReply = webActivity(hub, user, session)
    ensure(privateReply, '该对话不支持此操作', 403)
    return { ok: true, privateReply }
  })
  app.post('/api/stop', async (req) => {
    hub.stop(hub.get(account(req), z.object({ id }).parse(req.body).id))
    return { ok: true }
  })
  if (hub.demo)
    app.post('/api/simulate', async (req) => {
      const input = z
        .object({
          platform,
          text: z.string().trim().min(1).max(32000),
          group: z.string().optional(),
          mention: z.boolean().optional(),
        })
        .parse(req.body)
      const p = input.platform
      const id = account(req).ids[p]
      ensure(id, '请先在成员权限里配置账号 ID')
      const response = await hub.dispatch({
        id: crypto.randomUUID(),
        chat: input.group || 'private-' + p,
        group: !!input.group,
        platform: p,
        mention: input.mention ?? true,
        text: input.text,
        sender: id,
      })
      return { response: response ?? '已模拟平台投递，请查看消息记录。' }
    })
  if (config.runtime && !config.bot && !config.dev) return app
  app.post('/worker/claim', async (req) => {
    const kind = worker(req)
    const input = z
      .object({
        host: short,
        agents: z.array(agent),
        models: catalog.optional(),
        projects: z.array(z.object({ name: short, branch: z.string().max(512) })),
      })
      .parse(req.body)
    return { job: await hub.claim(kind, input) }
  })
  app.post('/worker/pulse', async (req) => {
    const kind = worker(req)
    const p = address.extend({ step: z.string().max(256).optional() }).parse(req.body)
    return { active: hub.pulse(kind, p.session, p.id, p.step) }
  })
  app.post('/worker/finish', async (req) => {
    const kind = worker(req)
    const p = address.extend({ result }).parse(req.body)
    ensure(hub.pulse(kind, p.session, p.id), '任务已结束', 409)
    hub.finish(p.session, p.id, p.result)
    return { ok: true }
  })
  return app
}
