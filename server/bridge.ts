import { z } from 'zod'
import { readFileSync } from 'node:fs'
import { ensure, Problem } from './hub.ts'
import { platformAdmin, platformReadOnly } from './platform-access.ts'
import type { Hub } from './hub.ts'
import { hash, key, Records } from './store.ts'
import type {
  Member,
  Platform,
  Source,
  RemoteAgent,
  RemoteApproval,
  RemoteDetail,
  RemoteSession,
  RemoteIndex,
  RemoteFiles,
} from '../shared.ts'
import { modelPattern, permissions, platforms, remoteAgents } from '../shared.ts'
import { development } from '../shared.ts'
import { transcript, visible, usage } from './bridge-messages.ts'
import type { Row } from './bridge-messages.ts'
import { machineModels, sessionModels } from './bridge-models.ts'
import { historyRequest, importProblem, importRequest, NativeHistory } from './bridge-native.ts'
import type { MessagePage } from '../shared.ts'
export { visible } from './bridge-messages.ts'

const id = z.string().regex(/^[a-zA-Z0-9_-][\w.:-]{0,255}$/)
// OpenCode v2 appends a # and a unique suffix to the underlying tool call ID.
const approvalId = z
  .string()
  .max(256)
  .regex(/^[\w-][\w.:-]*(?:#[\w-]+)?$/)
const relpath = z
  .string()
  .min(1)
  .max(1500)
  .refine((p) => !/^[/\\]|^[A-Za-z]:|[\0\r\n]/.test(p) && !p.split(/[/\\]/).includes('..'))
const model = z.string().regex(modelPattern)
const level = z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/)
const agent = z.enum(Object.keys(remoteAgents) as RemoteAgent[])
const target = z.object({ id })
export const operation = z.discriminatedUnion('op', [
  z.object({ op: z.literal('index') }),
  historyRequest,
  importRequest,
  target.extend({
    op: z.literal('older'),
    before: z.object({ at: z.int().nonnegative(), seq: z.int().positive(), epoch: z.int().nonnegative() }),
  }),
  target.extend({ op: z.literal('agents') }),
  target.extend({ op: z.literal('machineModels'), agent, directory: z.string().min(1).max(1500) }),
  target.extend({
    op: z.literal('spawn'),
    directory: z.string().min(1).max(1500),
    agent,
    worktree: z.boolean(),
    model: model.optional(),
    effort: level.optional(),
  }),
  target.extend({ op: z.literal('detail') }),
  target.extend({ op: z.literal('models') }),
  target.extend({
    op: z.literal('send'),
    text: z.string().trim().min(1).max(32000),
    delivery: z.enum(['queue', 'steer']).default('queue'),
    scheduledAt: z.number().int().positive().optional(),
  }),
  target.extend({ op: z.literal('decide'), request: approvalId, allow: z.boolean() }),
  target.extend({ op: z.literal('unlink'), platform: z.enum(platforms) }),
  target.extend({
    op: z.literal('files'),
    kind: z.enum(['directory', 'file', 'git', 'diff']),
    path: relpath,
    staged: z.boolean().optional(),
  }),
  target.extend({
    op: z.literal('change'),
    field: z.enum(['model', 'effort', 'permission', 'plan', 'tier']),
    value: z.string().max(124),
  }),
  target.extend({
    op: z.literal('action'),
    action: z.enum(['resume', 'switch', 'abort', 'archive', 'fork']),
  }),
])
type Operation = z.infer<typeof operation>
type Profile = { url: string; web: string; token: string; sessionIdField?: string }
type Tail = {
  messages: Row[]
  page: {
    epoch?: number
    reset?: boolean
    hasMore?: boolean
    nextBeforeAt?: number | null
    nextBeforeSeq?: number | null
  }
}
type WireSession = {
  id: string
  active: boolean
  thinking: boolean
  updatedAt: number
  pendingRequestsCount?: number
  metadata?: {
    name?: string
    summary?: { text?: string }
    path?: string
    machineId?: string
    lifecycleState?: string
    flavor?: RemoteAgent
    agentSessionId?: string
    claudeSessionId?: string
    codexSessionId?: string
    opencodeSessionId?: string
  }
  model?: string | { modelId: string; provider: string }
  modelReasoningEffort?: string
  effort?: string
  permissionMode?: string
  collaborationMode?: string
  serviceTier?: string
  todos?: RemoteDetail['todos']
  agentState?: {
    controlledByUser?: boolean
    requests?: Record<string, { tool: string; arguments: unknown }>
  }
}
type WireMachine = {
  id: string
  active: boolean
  metadata?: { host?: string; displayName?: string; platform?: string; workspaceRoots?: string[] }
}
type Cursor = { seq: number; at: number; epoch?: number }
type Binding = {
  id: string
  nonce: string
  uid: string
  remote: string
  platform: Platform
  chat: string
  sender: string
  scope: string
  cursor: Cursor
  recent: string[]
  notified: string[]
}
export type Transport = {
  (path: string, body?: unknown): Promise<unknown>
  events?(session: string, signal: AbortSignal): Promise<ReadableStream<Uint8Array>>
}
function origin(s: string) {
  const url = new URL(s)
  ensure(
    ['https:', 'http:'].includes(url.protocol) && url.origin === s.replace(/\/$/, ''),
    '远端地址须为独立的 HTTP(S) 站点根地址',
  )
  return url.origin
}
function transport(profile: Profile): Transport {
  let jwt: Promise<string> | undefined
  async function requestJson(path: string, body?: unknown, bearer?: string, signal?: AbortSignal) {
    try {
      return await fetch(profile.url + '/api/' + path, {
        method: body === undefined ? 'GET' : 'POST',
        redirect: 'error',
        signal:
          signal ??
          AbortSignal.timeout(
            /\/(spawn|resume|archive|fork|import-sessions|sync-session)$|^\w+\/sessions\?/.test(path)
              ? 100000
              : 18000,
          ),
        headers: {
          'Content-Type': 'application/json',
          ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}),
        },
        body: JSON.stringify(body),
      })
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError')
        throw new Problem('远端响应超时，请刷新会话状态后再决定是否重试', 504)
      throw new Problem('远程服务 暂时无法连接，请检查服务和地址', 502)
    }
  }
  async function login() {
    const r = await requestJson('auth', { accessToken: profile.token })
    ensure(r.ok, '远端认证失败，请检查远程连接配置', 502)
    const v = await r.json()
    ensure(typeof v.token === 'string', '远端未返回有效的登录凭证', 502)
    return v.token as string
  }
  async function authenticated(path: string, body?: unknown, signal?: AbortSignal) {
    for (let n = 0; n < 2; n++) {
      const current = (jwt ??= login())
      const token = await current.catch((e) => {
        if (jwt === current) jwt = undefined
        throw e
      })
      const r = await requestJson(path, body, token, signal)
      if (r.status === 401) {
        await r.body?.cancel()
        if (jwt === current) jwt = undefined
        continue
      }
      return { r, token }
    }
    throw new Problem('远端认证已过期', 502)
  }
  const api: Transport = async (path, body) => {
    const { r, token } = await authenticated(path, body)
    const data = await r.json().catch(() => null)
    if (!r.ok || !data || data.success === false || data.type === 'error' || data.ok === false) {
      if (path === 'codex/sync-session') throw importProblem()
      if (path.endsWith('/import-sessions')) throw importProblem(data?.results?.[0]?.error?.code)
      const error =
        typeof data?.error === 'string'
          ? data.error
          : typeof data?.message === 'string'
            ? data.message
            : '操作失败，请检查会话状态与 Agent 能力'
      throw new Problem(
        '远程会话 · ' + error.replaceAll(profile.token, '…').replaceAll(token, '…').slice(0, 300),
        r.status === 404 ? 404 : 422,
      )
    }
    return data
  }
  api.events = async (session, signal) => {
    const path = 'events?sessionId=' + encodeURIComponent(id.parse(session))
    const { r } = await authenticated(path, undefined, signal)
    if (!r.ok || !r.body || !r.headers.get('content-type')?.startsWith('text/event-stream')) {
      await r.body?.cancel()
      throw new Problem('当前远端暂不提供会话事件', 502)
    }
    return r.body
  }
  return api
}
function approvals(s: WireSession): RemoteApproval[] {
  return Object.entries(s.agentState?.requests ?? {}).map(([request, r]) => {
    const args = JSON.stringify(r.arguments ?? {}, null, 2)
    return {
      id: request,
      tool: r.tool,
      args: args.slice(0, 16000),
      interactive:
        args.length > 16000 ||
        /question|user.?input|elicitation|exitplanmode/i.test(r.tool) ||
        !approvalId.safeParse(request).success,
    }
  })
}
function cursor(row: Row | undefined, page: Tail['page']): Cursor {
  return { seq: row?.seq ?? 0, at: row?.invokedAt ?? row?.createdAt ?? 0, epoch: page.epoch }
}
const prefix = (sid: string) => 'sessions/' + encodeURIComponent(id.parse(sid))
const localId = (p: Platform) => 'egri-' + p + '-' + crypto.randomUUID()
function effortField(a: RemoteAgent) {
  return a === 'codex' || a === 'opencode' ? 'modelReasoningEffort' : 'effort'
}

function messagePage({ messages, page }: Tail): MessagePage {
  const { epoch, nextBeforeAt: at, nextBeforeSeq: seq } = page
  return {
    messages: transcript(messages),
    epoch,
    before: page.hasMore && at != null && seq != null && epoch != null ? { at, seq, epoch } : undefined,
  }
}
export class SessionBridge {
  history = new NativeHistory(this)
  hub: Hub
  uid: string
  web: string
  sessionIdField: string
  scope: string
  api: Transport
  bindings: Records<Binding>
  syncing = false
  constructor(hub: Hub, uid: string, profile: Profile, api?: Transport) {
    this.hub = hub
    this.uid = uid
    this.sessionIdField = profile.sessionIdField ?? 'bridgeSessionId'
    this.web = profile.web ? origin(profile.web) : ''
    this.scope = hash(JSON.stringify([uid, profile.url, profile.token]))
    this.api = api ?? transport({ ...profile, url: origin(profile.url) })
    this.bindings = new Records(hub.store.db, 'bridge_links')
    for (const b of this.bindings.all())
      if (platforms.includes(b.platform) && b.uid === uid && b.scope !== this.scope)
        this.bindings.delete(b.id)
  }
  async get<T>(path: string, body?: unknown) {
    return (await this.api(path, body)) as T
  }
  mine() {
    return this.bindings.all().filter((b) => b.scope === this.scope && platforms.includes(b.platform))
  }
  revoke(edit: Member, rotate: boolean) {
    for (const b of this.mine())
      if (rotate || !edit.enabled || !development(edit) || edit.ids[b.platform] !== b.sender)
        this.bindings.delete(b.id)
  }
  unlink(p: Platform, sid?: string) {
    for (const b of this.mine())
      if (b.platform === p && (!sid || b.remote === sid)) this.bindings.delete(b.id)
  }
  summary(s: WireSession): RemoteSession {
    const m = s.metadata,
      dir = m?.path ?? ''
    return {
      id: s.id,
      nativeId:
        m?.agentSessionId ??
        (m?.flavor === 'claude'
          ? m.claudeSessionId
          : m?.flavor === 'codex'
            ? m.codexSessionId
            : m?.flavor === 'opencode'
              ? m.opencodeSessionId
              : undefined),
      title: m?.name || m?.summary?.text?.slice(0, 90) || dir.split(/[/\\]/).at(-1) || s.id.slice(0, 12),
      directory: dir,
      machine: m?.machineId ?? '',
      agent: m?.flavor ?? 'codex',
      updated: s.updatedAt,
      archived: m?.lifecycleState === 'archived',
      active: s.active,
      thinking: s.thinking,
      local: !!s.agentState?.controlledByUser,
      pending: s.pendingRequestsCount ?? Object.keys(s.agentState?.requests ?? {}).length,
      model: typeof s.model === 'string' ? s.model : (s.model?.modelId ?? ''),
      effort: s.modelReasoningEffort ?? s.effort ?? '',
      permission: s.permissionMode ?? '',
      collaboration: s.collaborationMode ?? 'default',
      tier: s.serviceTier ?? 'standard',
      links: this.mine()
        .filter((b) => b.remote === s.id)
        .map((b) => b.platform),
    }
  }
  async sessions() {
    return (await this.get<{ sessions: WireSession[] }>('sessions')).sessions.map((s) => this.summary(s))
  }
  async machines() {
    return (await this.get<{ machines: WireMachine[] }>('machines')).machines
      .filter((m) => m.active !== false)
      .map((m) => ({
        id: m.id,
        name: m.metadata?.displayName || m.metadata?.host || m.id,
        os: m.metadata?.platform ?? '',
        roots: m.metadata?.workspaceRoots ?? [],
      }))
  }
  async session(sid: string) {
    return (await this.get<{ session: WireSession }>(prefix(sid))).session
  }
  async read(sid: string, c?: Cursor, limit = 200) {
    const params = new URLSearchParams({ limit: String(limit) })
    if (c?.seq) {
      params.set('afterSeq', String(c.seq))
      params.set('afterAt', String(c.at))
      if (c.epoch !== undefined) params.set('epoch', String(c.epoch))
    }
    return this.get<Tail>(prefix(sid) + '/messages?' + params)
  }
  async detail(sid: string): Promise<RemoteDetail> {
    const [s, t] = await Promise.all([this.session(sid), this.read(sid)])
    return {
      session: this.summary(s),
      ...messagePage(t),
      tokens: usage(t.messages),
      approvals: approvals(s),
      todos: (s.todos ?? []).map((t) => ({ content: t.content, status: t.status })),
    }
  }
  async change(sid: string, field: string, value: string, authorize?: () => void) {
    const s = this.summary(await this.session(sid))
    authorize?.()
    const root = prefix(sid) + '/'
    if (field === 'model') await this.api(root + 'model', { model: value ? model.parse(value) : null })
    if (field === 'effort') {
      const name = effortField(s.agent)
      await this.api(root + (name === 'effort' ? 'effort' : 'model-reasoning-effort'), {
        [name]: value ? level.parse(value) : null,
      })
    }
    if (field === 'plan')
      await this.api(root + 'collaboration-mode', { mode: z.enum(['default', 'plan']).parse(value) })
    if (field === 'tier')
      await this.api(root + 'service-tier', { serviceTier: z.enum(['standard', 'fast']).parse(value) })
    if (field === 'permission') {
      ensure(Object.hasOwn(permissions[s.agent] ?? {}, value), '无效权限模式')
      await this.api(root + 'permission-mode', { mode: value })
    }
  }
  async decide(sid: string, request: string, allow: boolean) {
    const current = approvals(await this.session(sid)).find((a) => a.id === request)
    ensure(current, '该请求已处理或不存在', 409)
    ensure(!current.interactive, '请在远端完整界面核对并回答该请求')
    await this.api(
      prefix(sid) +
        '/permissions/' +
        encodeURIComponent(approvalId.parse(request)) +
        (allow ? '/approve' : '/deny'),
      { decision: allow ? 'approved' : 'denied' },
    )
  }
  async files(o: Extract<Operation, { op: 'files' }>): Promise<RemoteFiles> {
    const root = prefix(o.id) + '/',
      path = encodeURIComponent(o.path)
    if (o.kind === 'directory') {
      const res = await this.get<{ entries: { name: string; type: string }[] }>(
        root + 'directory?path=' + path,
      )
      return {
        entries: res.entries
          .filter((e) => ['directory', 'file'].includes(e.type))
          .map(({ name, type }) => ({ name, type })),
      }
    }
    if (o.kind === 'file') {
      const res = await this.get<{ content: string }>(root + 'file?path=' + path)
      ensure(res.content.length < 1400000, '文件太大，请使用远端完整界面')
      const buffer = Buffer.from(res.content, 'base64')
      ensure(!buffer.includes(0), '此处仅预览文本文件')
      return { text: buffer.toString('utf8') }
    }
    const git = async (p: string) => (await this.get<{ stdout: string }>(root + p)).stdout
    if (o.kind === 'diff')
      return { text: (await git('git-diff-file?path=' + path + '&staged=' + !!o.staged)).slice(0, 500000) }
    const [text, ...stats] = await Promise.all([
      git('git-status'),
      git('git-diff-numstat?staged=false'),
      git('git-diff-numstat?staged=true'),
    ])
    const diffs = stats.flatMap((v, i) =>
      v
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [added, removed, path] = line.split('\t')
          return { added, removed, path, staged: !!i }
        })
        .filter((d) => !!d.path),
    )
    return { text, diffs }
  }
  async run(o: Operation, authorizeSpawn?: () => void) {
    if (o.op === 'index') {
      const [sessions, machines] = await Promise.all([this.sessions(), this.machines()])
      return { sessions, machines } satisfies RemoteIndex
    }
    const sid = o.id
    if (o.op === 'nativeHistory') return this.history.list(o)
    if (o.op === 'importNative') return this.history.import(o)
    if (o.op === 'older') {
      const { seq, at, epoch } = o.before
      // The bridge only accepts epoch on forward cursors. Check it on the response instead.
      const params = new URLSearchParams({
        limit: '200',
        beforeSeq: String(seq),
        beforeAt: String(at),
      })
      const tail = await this.get<Tail>(prefix(sid) + '/messages?' + params)
      ensure(!tail.page.reset && tail.page.epoch === epoch, '历史已变更，请刷新会话', 409)
      return messagePage(tail)
    }
    if (o.op === 'agents') {
      const res = await this.get<{ agents: { agent: RemoteAgent; available: boolean }[] }>(
        'machines/' + sid + '/agent-availability',
      )
      return {
        agents: res.agents
          .filter((a) => a.available && Object.hasOwn(remoteAgents, a.agent))
          .map((a) => a.agent),
      }
    }
    if (o.op === 'spawn' || o.op === 'machineModels') {
      const machine = (await this.machines()).find((m) => m.id === sid)
      ensure(machine?.roots.includes(o.directory), '请选择此运行设备上已配置的工作目录')
      if (o.op === 'machineModels') return machineModels(this.api, sid, o.agent, o.directory)
      authorizeSpawn?.()
      const permissionMode = Object.keys(permissions[o.agent] ?? {})[0]
      const res = await this.get<{ sessionId?: string }>('machines/' + sid + '/spawn', {
        directory: o.directory,
        agent: o.agent,
        sessionType: o.worktree ? 'worktree' : 'simple',
        permissionMode,
        model: o.model,
        [effortField(o.agent)]: o.effort,
      })
      ensure(res.sessionId, '未获得新会话 ID，请在远端中查看创建结果')
      return { id: res.sessionId }
    }
    if (o.op === 'detail') return this.detail(sid)
    if (o.op === 'files') return this.files(o)
    if (o.op === 'models') {
      const s = this.summary(await this.session(sid))
      const a = agent.parse(s.agent)
      return sessionModels(this.api, prefix(sid), a, s.machine, s.model)
    }
    if (o.op === 'send')
      await this.api(prefix(sid) + '/messages', {
        text: o.text,
        localId: crypto.randomUUID(),
        deliveryMode: o.delivery,
        scheduledAt: o.scheduledAt,
      })
    if (o.op === 'change') await this.change(sid, o.field, o.value)
    if (o.op === 'unlink') this.unlink(o.platform, sid)
    if (o.op === 'decide') await this.decide(sid, o.request, o.allow)
    if (o.op === 'action') {
      const result = await this.get<{ sessionId?: string }>(
        prefix(sid) + '/' + o.action,
        o.action === 'fork' ? { latestCompleted: true } : {},
      )
      return { ok: true, id: result.sessionId }
    }
    return { ok: true }
  }

  valid(b: Binding) {
    const u = this.hub.store.accounts.get(this.uid)
    return (
      u?.enabled &&
      development(u) &&
      u.ids[b.platform] === b.sender &&
      this.bindings.get(b.id)?.nonce === b.nonce
    )
  }
  async receive(e: Source): Promise<string | undefined> {
    const user = this.hub.store.accounts.get(this.uid)
    if (e.group || !user?.enabled || !development(user) || !e.sender || user.ids[e.platform] !== e.sender)
      return
    const [cmd, arg, extra] = e.text.trim().split(/\s+/)
    const b = this.mine().find(
      (l) => l.platform === e.platform && l.chat === e.chat && l.sender === e.sender,
    )
    const authorize = () => {
      ensure(
        platformAdmin(this.hub.store.accounts.get(this.uid), e.platform, e.sender),
        platformReadOnly,
        403,
      )
      if (b) ensure(this.valid(b), '同步已取消', 403)
    }
    if (cmd === '!bridge') {
      if (arg === 'machines') {
        const machines = await this.machines()
        return (
          (
            await Promise.all(
              machines.map(async (m) => {
                const r = await this.run({ op: 'agents', id: m.id })
                const agents = 'agents' in r ? (r.agents ?? []) : []
                return [
                  m.name + ' · ' + m.id,
                  agents.join(' / ') || '未检测到 Agent',
                  ...(user.role === 'admin'
                    ? m.roots.map(
                        (path) => '!bridge new ' + m.id + ' ' + (agents[0] || 'codex') + ' ' + path,
                      )
                    : []),
                ].join('\n')
              }),
            )
          ).join('\n\n') || '暂无在线设备'
        )
      }
      if (arg === 'new') {
        authorize()
        const match = /^!bridge\s+new\s+(\S+)\s+(\S+)\s+(.+)$/.exec(e.text.trim())
        ensure(
          match && id.safeParse(match[1]).success && agent.safeParse(match[2]).success,
          '用法为 !bridge new 设备ID Agent 工作目录，可先发送 !bridge machines',
        )
        const result = await this.run(
          {
            op: 'spawn',
            id: match[1],
            agent: agent.parse(match[2]),
            directory: match[3],
            worktree: false,
          },
          authorize,
        )
        ensure('id' in result && result.id, '未获取新会话 ID')
        return this.receive({ ...e, text: '!bridge ' + result.id })
      }
      if (!arg)
        return (
          (await this.sessions())
            .map((s) => (s.active ? '在线' : '离线') + ' · ' + s.title + '\n!bridge ' + s.id)
            .join('\n') || '暂无远程会话'
        )
      ensure(id.safeParse(arg).success, '用法为 !bridge 会话ID')
      const [s, t] = await Promise.all([this.session(arg), this.read(arg, undefined, 1)])
      const u = this.hub.store.accounts.get(this.uid)
      ensure(u?.enabled && development(u) && u.ids[e.platform] === e.sender, '账号授权已变更', 403)
      this.hub.store.transaction(() => {
        for (const local of this.hub.store.sessions.all()) {
          if (local.links.some((l) => l.platform === e.platform && l.chat === e.chat && !l.group))
            this.hub.update(local, { unlink: e.platform })
        }
        this.unlink(e.platform)
        this.bindings.put({
          id: this.uid + '-' + e.platform,
          nonce: key(),
          scope: this.scope,
          uid: this.uid,
          platform: e.platform,
          sender: e.sender,
          chat: e.chat,
          remote: arg,
          cursor: cursor(t.messages.at(-1), t.page),
          recent: [],
          notified: [],
        })
      })
      return (
        (u.role === 'admin' ? '已同步远端「' : '已只读同步远端「') +
        this.summary(s).title +
        '」\n!settings 会话参数 · !history 最近消息 · !leave 解绑' +
        (u.role === 'admin' ? ' · !stop 中断' : '')
      )
    }
    if (!b || !this.valid(b)) return
    if (!['!leave', '!history', '!models'].includes(cmd) && !(cmd === '!settings' && !arg)) authorize()
    const sid = b.remote
    if (cmd === '!leave') {
      this.unlink(e.platform)
      return '已退出远端同步'
    }
    if (cmd === '!history') {
      const d = await this.detail(sid)
      return (
        d.messages
          .filter((m) => m.role !== 'tool' && !m.live)
          .slice(-8)
          .map((m) => (m.role === 'user' ? '我' : 'Agent') + ' · ' + m.text.slice(0, 800))
          .join('\n\n') || '暂无历史消息'
      )
    }
    if (cmd === '!stop' || cmd === '!switch' || cmd === '!resume') {
      const r = await this.run({
        op: 'action',
        id: sid,
        action: cmd === '!stop' ? 'abort' : cmd === '!switch' ? 'switch' : 'resume',
      })
      if ('id' in r && r.id && r.id !== sid) return '新会话已恢复，请绑定 !bridge ' + r.id
      return '已处理 ' + cmd
    }
    if (cmd === '!models') {
      const r = await this.run({ op: 'models', id: sid })
      return (
        ('models' in r && r.models?.map((m) => m.id + ' ' + m.efforts.join(' / ')).join('\n')) ||
        '请在远端选择模型'
      )
    }
    if (['!model', '!effort', '!settings', '!plan'].includes(cmd)) {
      if (arg) {
        ensure(
          cmd !== '!settings' && !extra && modelPattern.test(arg),
          '用法为 !model 模型ID、!effort 强度 或 !plan plan/default',
        )
        await this.change(sid, cmd.slice(1), cmd !== '!plan' && arg === 'default' ? '' : arg, authorize)
      }
      const s = this.summary(await this.session(sid))
      return [
        s.title + ' · ' + s.agent,
        '模型 ' + (s.model || '默认') + ' · 思考强度 ' + (s.effort || '默认'),
        '权限 ' + (s.permission || '默认') + ' · 协作 ' + s.collaboration,
        '待审批 ' + s.pending + ' · 请在网页核对工具参数及审批',
      ].join('\n')
    }
    if (cmd.startsWith('!') && cmd !== '!steer')
      return '远程会话 · !settings !models !model !effort !plan !history !stop !resume !switch !steer !leave'
    const text = cmd === '!steer' ? e.text.trim().slice(6).trim() : e.text.trim()
    ensure(text && text.length <= 32000, '请提供 1 至 32000 字的消息')
    await this.api(prefix(sid) + '/messages', {
      text,
      localId: localId(e.platform),
      deliveryMode: cmd === '!steer' ? 'steer' : 'queue',
    })
    return '已发送至远端'
  }
  async syncOne(b: Binding) {
    if (!this.valid(b)) return
    const [tail, s] = await Promise.all([this.read(b.remote, b.cursor), this.session(b.remote)])
    if (!this.valid(b)) return
    const send = async (text: string, markdown = false) => {
      ensure(this.valid(b), '同步已取消')
      await this.hub.send(
        { platform: b.platform, chat: b.chat },
        text,
        undefined,
        markdown ? { markdown: true } : undefined,
      )
    }
    const persist = () => {
      if (this.valid(b)) this.bindings.put(b)
    }
    if (tail.page.reset) {
      await send('远端历史记录已变更，请使用 !history 查看最近消息。')
      b.cursor = cursor(tail.messages.at(-1), tail.page)
      b.recent = []
      persist()
      return
    }
    for (const row of tail.messages) {
      const message = visible(row)
      if (
        message &&
        ['user', 'agent', 'error'].includes(message.role) &&
        !b.recent.includes(row.id) &&
        !row.localId?.startsWith('egri-' + b.platform + '-')
      ) {
        await send(
          (message.role === 'user' ? '我 · ' : message.role === 'error' ? '错误 · ' : '') + message.text,
          message.role === 'agent',
        )
      }
      b.cursor = cursor(row, tail.page)
      b.recent = [...b.recent, row.id].slice(-256)
      persist()
    }
    const pending = approvals(s)
    const newItems = pending.filter((a) => !b.notified.includes(a.id))
    if (newItems.length) {
      await send(
        '远端等待审批 · ' +
          newItems.map((a) => a.tool).join('、') +
          '\n请在工作台核对请求详情。' +
          (this.web ? '\n' + this.web + '/' + prefix(b.remote) : ''),
      )
    }
    b.notified = pending.map((a) => a.id)
    persist()
  }
  async sync() {
    if (this.syncing) return
    this.syncing = true
    try {
      await Promise.allSettled(
        this.mine()
          .filter((b) => this.hub.platforms[b.platform] === 'online')
          .map((b) => this.syncOne(b)),
      )
    } finally {
      this.syncing = false
    }
  }
}
export function configureBridge(hub: Hub, env: NodeJS.ProcessEnv) {
  const cfg = z.object({
    url: z.string(),
    web: z.string().default(''),
    token: z.string().min(1),
    sessionIdField: z
      .string()
      .regex(/^[a-zA-Z][a-zA-Z0-9_]{0,48}SessionId$/)
      .optional(),
  })
  const profiles: Record<string, Profile> = env.EGRI_BRIDGE_PROFILES_FILE
    ? z.record(id, cfg).parse(JSON.parse(readFileSync(env.EGRI_BRIDGE_PROFILES_FILE, 'utf8')))
    : {}
  if (env.EGRI_BRIDGE_URL || env.EGRI_BRIDGE_TOKEN) {
    const owner = id.parse(env.EGRI_BRIDGE_OWNER || 'admin')
    ensure(!Object.hasOwn(profiles, owner), '重复的远端成员配置')
    profiles[owner] = cfg.parse({
      url: env.EGRI_BRIDGE_URL,
      web: env.EGRI_BRIDGE_PUBLIC_URL,
      token: env.EGRI_BRIDGE_TOKEN,
      sessionIdField: env.EGRI_BRIDGE_SESSION_ID_FIELD,
    })
  }
  for (const [uid, profile] of Object.entries(profiles)) {
    hub.bridge.set(uid, new SessionBridge(hub, uid, profile))
  }
}
