import { z } from 'zod'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { botRight, botRights, type Bot, type Member, type BotRight } from '../shared.ts'
import {
  groupIdPattern,
  type TeamView,
  type TeamAsset,
  type AssetRevision,
  type GroupDefaults,
} from '../team.ts'
import { ensure, type Hub } from './hub.ts'
import { key, hash, type Store } from './store.ts'
import { credential } from './runtime/steps.ts'
import { rebuild } from './team-index.ts'
import { environmentPlugin } from './integration-plugins.ts'
import { localSkillName, type GroupSkill } from './group-skills.ts'
import {
  grantableSkills,
  expireGroupSkills,
  grants,
  saveGrant,
  skillCatalog,
} from './group-skill-grants.ts'

const id = z.string().min(1).max(64)
const name = z
  .string()
  .trim()
  .min(1)
  .max(90)
  .refine((t) => !credential.test(t) && !/[<>\r\n\0]/.test(t))
const chat = z.string().min(1).max(160)
const exclusions = z.array(chat.regex(groupIdPattern)).max(200)
const kind = z.enum(['knowledge', 'skill'])
const base = { bot: id, revision: id }
const endpoint = z.discriminatedUnion('action', [
  z.strictObject({
    ...base,
    action: z.literal('groupSkills'),
    environment: z.literal(true).optional(),
    mode: z.enum(['grant', 'revoke', 'exclude']),
    items: z
      .array(
        z.strictObject({
          name: localSkillName,
          digest: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
        }),
      )
      .min(1)
      .max(200),
    excluded: exclusions.optional(),
  }),
  z.strictObject({
    ...base,
    action: z.literal('groupDefault'),
    kind,
    enabled: z.boolean(),
    excluded: exclusions,
  }),
  z.strictObject({ ...base, action: z.literal('policy'), required: z.boolean() }),
  z.strictObject({
    ...base,
    action: z.literal('configure'),
    name,
    context: z.enum(['current', 'short', 'standard']),
  }),
  z.strictObject({ ...base, action: z.literal('members'), users: z.array(id).max(300) }),
  z.strictObject({
    ...base,
    action: z.literal('groups'),
    chat,
    activity: z.enum(['quiet', 'mention']),
    reply: z.enum(['auto', 'quote', 'thread', 'chat']),
  }),
  z.strictObject({
    ...base,
    action: z.literal('draft'),
    directRevision: id.optional(),
    kind,
    name,
    content: z
      .string()
      .trim()
      .min(1)
      .max(200000)
      .refine((t) => !credential.test(t) && !t.includes('\0')),
    private: z.boolean(),
    groups: z.array(chat).max(20),
    groupMode: z.enum(['default', 'all']).optional(),
    excludedGroups: exclusions.optional(),
    asset: id.optional(),
  }),
  z.strictObject({
    ...base,
    action: z.literal('transition'),
    directRevision: id.optional(),
    asset: id,
    version: z.int().positive(),
    step: z.enum(['submit', 'approve', 'reject', 'publish', 'rollback', 'withdraw']),
    comment: z
      .string()
      .trim()
      .max(400)
      .refine((t) => !credential.test(t))
      .optional(),
  }),
])
type Edit = z.infer<typeof endpoint>
function personalGroups(store: Store, bot: Bot) {
  const groups = new Map(bot.rules.filter((r) => r.platform === 'feishu').map((r) => [r.chat, r]))
  const fallback = bot.defaultGroupRule
  if (fallback?.activity === 'mention') {
    // Default-rule rooms need no group exception. Only use locally known identifiers.
    const rooms = store.db
      .prepare(`SELECT DISTINCT json_extract(json,'$.links[0].chat') AS chat FROM sessions
      WHERE json_extract(json,'$.bot')=? AND json_extract(json,'$.groupRoom')=1
      AND json_extract(json,'$.links[0].platform')='feishu' AND json_extract(json,'$.links[0].group')=1`)
    for (const { chat } of rooms.all(bot.id)) {
      if (typeof chat === 'string' && !groups.has(chat))
        groups.set(chat, { ...fallback, platform: 'feishu', chat })
    }
  }
  return [...groups.values()].filter((g) => g.activity === 'mention')
}
function scope(hub: Hub, user: Member, id: string) {
  const rights = (Object.keys(botRights) as BotRight[]).filter((r) => botRight(user, id, r))
  const bot = hub.store.bots.get(id)
  ensure(bot && rights.length, '此智能体未授权管理', 403)
  if (bot.backend === 'personal') {
    ensure(user.id === 'admin' && user.role === 'admin', '个人助手资料仅限本人管理', 403)
    const rights: BotRight[] = ['knowledge', 'skill', 'publish']
    return { rights, bot, groups: personalGroups(hub.store, bot), members: [] }
  }
  const grant = user.botGrants?.find((g) => g.bot === id)
  const groups = bot.rules.filter(
    (g) => g.platform === 'feishu' && (user.role === 'admin' || grant?.groups.includes(g.chat)),
  )
  const members = rights.includes('members')
    ? hub.store.accounts
        .all()
        .filter(
          (m) =>
            m.role === 'member' && m.enabled && (user.role === 'admin' || grant?.members.includes(m.id)),
        )
        .map((m) => ({ id: m.id, name: m.name, selected: bot.users.includes(m.id) }))
    : []
  return { rights, bot, groups, members }
}
function assets(store: Store, bot: string) {
  return store.db
    .prepare('SELECT json FROM team_assets WHERE bot=? ORDER BY rowid DESC')
    .all(bot)
    .map((row) => JSON.parse(String(row.json)) as TeamAsset)
}
function withinGroups(item: TeamAsset, user: Member, groups: Bot['rules']) {
  return (
    user.role === 'admin' ||
    item.versions.every(
      (v) => !v.groupMode && v.groups.every((chat) => groups.some((g) => g.chat === chat)),
    )
  )
}
function configuration(store: Store, bot: Bot, user: Member) {
  const rows =
    bot.backend === 'personal'
      ? store.db
          .prepare(
            'SELECT kind, enabled, exceptions, revision FROM team_group_defaults WHERE bot=? ORDER BY kind',
          )
          .all(bot.id)
      : []
  const groupDefaults: GroupDefaults = {}
  for (const row of rows) {
    groupDefaults[kind.parse(row.kind)] = {
      enabled: !!row.enabled,
      excluded: JSON.parse(String(row.exceptions)),
    }
  }
  const stamp =
    bot.backend === 'personal' &&
    store.db
      .prepare(
        "SELECT max(seq) AS seq FROM team_events WHERE bot=? AND json_extract(json,'$.action') IN ('grantLocal','revokeLocal','excludeLocal')",
      )
      .get(bot.id)?.seq
  return {
    revision: hash(JSON.stringify([bot, user.grantVersion, ...rows.map((r) => r.revision), stamp])),
    groupDefaults: bot.backend === 'personal' ? groupDefaults : undefined,
  }
}
function validReview(store: Store, bot: string, v: AssetRevision) {
  const reviewer = v.reviewer && store.accounts.get(v.reviewer)
  return !!(
    reviewer &&
    reviewer.id !== v.author &&
    reviewer.grantVersion === v.reviewerGrant &&
    botRight(reviewer, bot, 'review')
  )
}
function log(store: Store, bot: string, actor: string, action: string, name: string, version?: number) {
  store.db
    .prepare('INSERT INTO team_events(bot,json) VALUES(?,?)')
    .run(bot, JSON.stringify({ actor, action, name, version, time: Date.now() }))
}
function view(hub: Hub, user: Member, id: string): TeamView {
  const { bot, rights, groups, members } = scope(hub, user, id)
  const canSee = (kind: TeamAsset['kind']) =>
    rights.includes(kind) || rights.includes('review') || rights.includes('publish')
  const permitted = assets(hub.store, id).filter((a) => canSee(a.kind) && withinGroups(a, user, groups))
  return {
    id,
    name: bot.name,
    personal: bot.backend === 'personal',
    localSkills: bot.backend === 'personal' && !hub.demo && !!hub.groupSkillHome && !!hub.personal,
    allowGroupId: bot.backend === 'personal' && bot.defaultGroupRule?.activity === 'mention',
    reviewRequired: bot.backend !== 'personal' && (bot.teamReview?.required ?? true),
    rights,
    ...configuration(hub.store, bot, user),
    context: bot.context,
    members,
    groups: groups.map(({ platform, chat, activity, reply }) => ({ platform, chat, activity, reply })),
    assets: permitted.map((a) => ({
      ...a,
      needsReview: a.versions
        .filter(
          (v) => (v.state === 'approved' || v.state === 'published') && !validReview(hub.store, id, v),
        )
        .map((v) => v.version),
    })),
    events:
      rights.includes('publish') || rights.includes('review')
        ? hub.store.db
            .prepare('SELECT json FROM team_events WHERE bot=? ORDER BY seq DESC LIMIT 40')
            .all(id)
            .map((r) => JSON.parse(String(r.json)))
            .filter((e) => !e.version || permitted.some((a) => a.name === e.name))
        : [],
  }
}
function activate(hub: Hub, asset: TeamAsset, next?: AssetRevision) {
  const { store } = hub
  const personal = store.bots.get(asset.bot)?.backend === 'personal'
  if (next && asset.kind === 'skill') {
    const active = assets(store, asset.bot).filter(
      (a) => a.kind === 'skill' && a.active && a.id !== asset.id,
    )
    ensure(
      active.length < 16 &&
        active.reduce((n, a) => n + a.versions[a.active! - 1].content.length, next.content.length) <= 24000,
      '已发布技能总量过大，请先下线部分技能',
    )
  }
  asset.active = next?.version
  asset.release = key()
  rebuild(store, asset)
  clearContext(hub, asset.bot, new Set([asset.id]), personal)
}
function clearContext(
  hub: Hub,
  bot: string,
  ids: Set<string>,
  personal: boolean,
  affected: (scope: string) => boolean = () => true,
) {
  if (!ids.size) return
  const { store } = hub
  // A release cannot revive previously revoked context, even on a rollback.
  for (const s of store.sessions.all()) {
    if (s.bot !== bot || !affected(s.teamScope ?? '') || !s.teamUses?.some((ref) => ids.has(ref.id)))
      continue
    ensure(!personal || !s.job, '个人助手正在使用此资料，请在本轮结束后切换版本', 409)
    if (s.job) hub.stop(s)
    s.teamFloor = Number(
      store.db.prepare('SELECT max(seq) AS seq FROM messages WHERE session=?').get(s.id)?.seq ?? 0,
    )
    if (!personal)
      store.db
        .prepare(
          "INSERT OR IGNORE INTO team_retired SELECT seq FROM messages WHERE session=? AND seq>? AND json_extract(json,'$.role')='assistant'",
        )
        .run(s.id, s.teamFrom ?? 0)
    s.teamEpoch = key()
    delete s.teamFrom
    delete s.teamUses
    delete s.teamSources
    delete s.teamScope
    if (!personal)
      s.tasks = s.tasks?.filter(
        (task) =>
          !task.origin ||
          !store.db
            .prepare(
              "SELECT 1 FROM messages WHERE session=? AND seq IN (SELECT seq FROM team_retired) AND json_extract(json,'$.id')=?",
            )
            .get(s.id, task.origin),
      )
    s.notice = personal
      ? '知识、技能或使用范围已变更，后续提问使用新资料。'
      : '团队资料版本已变更，相关旧答复和引用该答复的任务已隔离。'
    store.sessions.put(s)
  }
}
function publish(hub: Hub, item: TeamAsset, v: AssetRevision, user: Member, direct: boolean) {
  v.publisher = user.id
  v.released = Date.now()
  v.state = 'published'
  if (direct) v.direct = true
  activate(hub, item, v)
}
function update(hub: Hub, user: Member, a: Edit, discovered?: Map<string, GroupSkill>) {
  const { store } = hub
  const { bot, rights, groups, members } = scope(hub, user, a.bot)
  const personal = bot.backend === 'personal'
  const { revision, groupDefaults } = configuration(store, bot, user)
  if (personal)
    ensure(
      a.action === 'groupDefault' ||
        a.action === 'groupSkills' ||
        a.action === 'draft' ||
        (a.action === 'transition' && ['publish', 'withdraw', 'rollback'].includes(a.step)),
      '个人助手资料仅支持本人起草、发布、下线或回滚',
      403,
    )
  const need = (right: BotRight) => ensure(rights.includes(right), '未授权该操作', 403)
  const check = (v: AssetRevision) => {
    ensure(!v.groupsExpired, '原接入已移除，请修订并重新选择群聊', 409)
    if (v.groupMode) {
      ensure(personal, '只有个人助手可使用动态群范围', 403)
      ensure(!v.groups.length, '指定群和动态群范围不能混用')
      return
    }
    ensure(!v.excludedGroups, '仅动态群范围支持排除群')
    ensure(v.private || v.groups.length, '请选择使用范围')
    ensure(
      v.groups.every(
        (chat) =>
          groups.some((g) => g.chat === chat) ||
          (personal &&
            bot.defaultGroupRule?.activity === 'mention' &&
            groupIdPattern.test(chat) &&
            !bot.rules.some((g) => g.chat === chat)),
      ),
      '群不在本次授权范围内',
      403,
    )
  }
  if (a.action !== 'transition' && (a.action !== 'draft' || !a.asset))
    ensure(a.revision === revision, '授权或配置已变化，请重新打开', 409)
  if (a.action === 'groupSkills') {
    ensure(personal && !hub.demo && hub.groupSkillHome && hub.personal, '仅本人可管理本机技能', 403)
    const adapter = environmentPlugin?.skill
    ensure(
      a.environment
        ? a.items.length === 1 && a.items[0].name === adapter
        : !a.items.some((i) => i.name === adapter),
      '请单独配置环境只读查询',
      403,
    )
    ensure(new Set(a.items.map((i) => i.name)).size === a.items.length, '技能不能重复')
    if (a.mode === 'exclude') ensure(a.items.length === 1 && !!a.excluded, '请单独设置技能例外')
    if (a.mode === 'revoke') ensure(!a.excluded, '撤销时无需指定排除群')
    const saved = new Map(grants(store, bot.id).map((g) => [g.name, g]))
    for (const { name, digest } of a.items) {
      const prev = saved.get(name)
      if (a.mode === 'revoke') {
        ensure(prev, '授权已变化，请刷新', 409)
        // Retain the environment's exclusions when temporarily disabled.
        if (a.environment) saveGrant(store, bot.id, name, 'off', prev.excluded)
        else store.db.prepare('DELETE FROM group_skill_grants WHERE bot=? AND name=?').run(bot.id, name)
      } else {
        ensure(digest && discovered?.get(name)?.digest === digest, '本机技能已变化，请刷新后核对', 409)
        if (a.mode === 'exclude') ensure(prev?.digest === digest, '请重新授权此版本', 409)
        const excluded = new Set([
          ...(a.mode === 'grant' && !a.environment ? (prev?.excluded ?? []) : []),
          ...(a.excluded ?? []),
        ])
        ensure(excluded.size <= 200, '每个技能最多排除 200 个群')
        if (prev)
          expireGroupSkills(
            store,
            bot.id,
            [...excluded].filter((chat) => !prev.excluded.includes(chat)),
          )
        saveGrant(
          store,
          bot.id,
          name,
          digest,
          [...excluded],
          prev?.digest === digest ? prev.revision : undefined,
        )
      }
      log(
        store,
        bot.id,
        user.id,
        { grant: 'grantLocal', revoke: 'revokeLocal', exclude: 'excludeLocal' }[a.mode],
        name,
      )
    }
    return
  }
  if (a.action === 'groupDefault') {
    ensure(personal, '仅个人助手可设置默认群范围', 403)
    const excluded = [...new Set(a.excluded)].sort()
    const previous = groupDefaults?.[a.kind]
    if (
      (previous?.enabled ?? false) === a.enabled &&
      JSON.stringify(previous?.excluded ?? []) === JSON.stringify(excluded)
    )
      return
    const followers = store.db
      .prepare("SELECT asset FROM team_live WHERE bot=? AND kind=? AND scope='default-groups'")
      .all(bot.id, a.kind)
    const revoked = a.enabled ? new Set(excluded.map((chat) => 'group:' + chat)) : null
    if (a.kind === 'skill' && previous?.enabled)
      expireGroupSkills(
        store,
        bot.id,
        a.enabled ? excluded.filter((chat) => !previous.excluded.includes(chat)) : null,
      )
    clearContext(hub, bot.id, new Set(followers.map((r) => String(r.asset))), true, (scope) =>
      revoked ? revoked.has(scope) : scope.startsWith('group:'),
    )
    store.db
      .prepare(
        `INSERT INTO team_group_defaults(bot,kind,enabled,exceptions,revision) VALUES(?,?,?,?,?)
      ON CONFLICT(bot,kind) DO UPDATE SET enabled=excluded.enabled, exceptions=excluded.exceptions, revision=excluded.revision`,
      )
      .run(bot.id, a.kind, Number(a.enabled), JSON.stringify(excluded), key())
    log(
      store,
      bot.id,
      user.id,
      a.enabled ? 'setGroupDefault' : 'resetGroupDefault',
      a.kind === 'skill' ? '技能' : '知识库',
    )
    return
  }
  if (a.action === 'policy') {
    ensure(user.role === 'admin', '仅系统管理员可调整发布审核', 403)
    bot.teamReview = { required: a.required, revision: key() }
    store.bots.put(bot)
    log(store, bot.id, user.id, a.required ? 'requireReview' : 'allowDirect', bot.name)
    return
  }
  if (a.action !== 'draft' && a.action !== 'transition') {
    need(a.action)
    if (a.action === 'configure') {
      bot.name = a.name
      bot.context = a.context
    }
    if (a.action === 'members') {
      ensure(
        a.users.every((id) => members.some((m) => m.id === id)),
        '使用人不在授权范围内',
        403,
      )
      bot.users = [...new Set([...bot.users.filter((id) => !members.some((m) => m.id === id)), ...a.users])]
    }
    if (a.action === 'groups') {
      const rule = groups.find((g) => g.chat === a.chat)
      ensure(rule, '群不在授权范围内', 403)
      rule.activity = a.activity
      rule.reply = a.reply
    }
    hub.saveBot(user, bot, true)
    log(store, bot.id, user.id, a.action, bot.name)
    return
  }
  // An ordinary publish request must never silently turn into an unreviewed release.
  const direct = a.directRevision !== undefined
  if (direct) {
    ensure(user.role === 'admin', '仅系统管理员可直接发布或回滚', 403)
    ensure(a.directRevision === revision, '发布设置已变化，请刷新后重新核对', 409)
    ensure(personal || bot.teamReview?.required === false, '当前智能体要求独立审核', 403)
    ensure(a.action === 'draft' || a.step === 'publish' || a.step === 'rollback', '操作不支持直接发布')
  }
  const list = assets(store, a.bot)
  let item = list.find((x) => x.id === a.asset)
  if (item) ensure(withinGroups(item, user, groups), '该资料超出委派范围', 403)
  if (a.asset) ensure(item && a.revision === item.revision, '版本已变化，请刷新后重新核对', 409)
  let v: AssetRevision
  let event: string = a.action === 'draft' ? 'draft' : a.step
  if (a.action === 'draft') {
    need(a.kind)
    ensure(a.kind !== 'skill' || a.content.length <= 6000, '技能最多 6000 字符')
    if (!item) {
      ensure(
        !list.some((x) => x.name === a.name) && !bot.skills.some((x) => x.name === a.name),
        '已有同名条目，请在原条目创建新版本',
        409,
      )
      item = { id: key(), bot: bot.id, name: a.name, kind: a.kind, revision: key(), versions: [] }
    }
    ensure(item.kind === a.kind && item.name === a.name, '条目名称或类型已变更', 409)
    const last = item.versions.at(-1)
    ensure(
      !last ||
        last.state === 'published' ||
        last.state === 'rejected' ||
        (last.state === 'draft' && last.author === user.id),
      '请先处理上一版草稿或审核',
      409,
    )
    v = {
      version: item.versions.length + 1,
      author: user.id,
      submitted: Date.now(),
      content: a.content,
      state: 'draft',
      private: a.private,
      groups: [...new Set(a.groups)],
      groupMode: a.groupMode,
      excludedGroups: a.excludedGroups && [...new Set(a.excludedGroups)],
    }
    check(v)
    if (last?.state === 'draft') {
      last.state = 'rejected'
      last.comment = '由作者修订'
    }
    item.versions.push(v)
    if (direct) {
      need('publish')
      log(store, bot.id, user.id, 'draft', item.name, v.version)
      publish(hub, item, v, user, true)
      event = 'directPublish'
    }
  } else {
    ensure(item, '找不到条目', 404)
    v = item.versions[a.version - 1]
    ensure(v, '版本不存在', 404)
    if (a.step !== 'withdraw' && a.step !== 'reject') check(v)
    switch (a.step) {
      case 'submit':
        need(item.kind)
        ensure(v.state === 'draft' && user.id === v.author, '仅起草人可提交草稿', 403)
        v.state = 'pending'
        break
      case 'approve':
      case 'reject':
        need('review')
        // Historical direct releases need a real review before a protected rollback.
        ensure(
          v.state === 'pending' ||
            (a.step === 'reject' && ['approved', 'draft'].includes(v.state)) ||
            (a.step === 'approve' &&
              (v.state === 'approved' || (v.state === 'published' && v.version !== item.active)) &&
              !validReview(store, bot.id, v)),
          '当前版本不能审核',
          409,
        )
        ensure(v.author !== user.id || a.step === 'reject', '不能审核通过自己提交的版本', 403)
        ensure(a.step !== 'reject' || a.comment, '请填写退回原因')
        if (v.state !== 'published') v.state = a.step === 'approve' ? 'approved' : 'rejected'
        v.reviewed = Date.now()
        v.reviewer = user.id
        v.reviewerGrant = user.grantVersion
        v.comment = a.comment
        break
      case 'publish':
      case 'rollback':
      case 'withdraw': {
        need('publish')
        if (a.step === 'withdraw') {
          ensure(item.active === v.version, '只能下线当前发布版本', 409)
          activate(hub, item)
          break
        }
        if (!direct) ensure(validReview(store, bot.id, v), '需要有效的独立审核', 403)
        ensure(
          a.step === 'publish'
            ? v.state === 'approved' ||
                (direct && (v.state === 'pending' || (v.state === 'draft' && v.author === user.id)))
            : v.state === 'published' && item.active !== v.version,
          '当前版本不能执行此操作，回滚仅限已发布版本',
          409,
        )
        if (a.step === 'publish') publish(hub, item, v, user, direct)
        else activate(hub, item, v)
        if (direct) event = a.step === 'publish' ? 'directPublish' : 'directRollback'
        break
      }
    }
  }
  item.revision = key()
  store.db
    .prepare('INSERT INTO team_assets VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json')
    .run(item.id, item.bot, JSON.stringify(item))
  log(store, a.bot, user.id, event, item.name, v.version)
}
export function registerTeam(app: FastifyInstance, hub: Hub, account: (req: FastifyRequest) => Member) {
  function ownerHome(req: FastifyRequest, bot: string) {
    const { bot: item } = scope(hub, account(req), bot)
    ensure(
      item.backend === 'personal' && !hub.demo && hub.personal && hub.groupSkillHome,
      '仅本人可管理本机技能',
      403,
    )
    return hub.groupSkillHome
  }
  app.get('/api/team/local-skills', async (req) => {
    const { bot } = z.strictObject({ bot: id }).parse(req.query)
    const skills = await grantableSkills(ownerHome(req, bot))
    ownerHome(req, bot)
    const user = account(req)
    return {
      revision: configuration(hub.store, hub.store.bots.get(bot)!, user).revision,
      skills: skillCatalog(hub.store, bot, skills),
    }
  })
  app.get('/api/team', async (req) =>
    view(hub, account(req), z.strictObject({ bot: id }).parse(req.query).bot),
  )
  app.post('/api/team', async (req) => {
    const input = endpoint.parse(req.body)
    const skills =
      input.action === 'groupSkills' && input.mode !== 'revoke'
        ? await grantableSkills(ownerHome(req, input.bot), new Set(input.items.map((i) => i.name)))
        : undefined
    hub.store.transaction(() => update(hub, account(req), input, skills))
    hub.changed()
    hub.outbox?.wake()
    return { ok: true }
  })
}
