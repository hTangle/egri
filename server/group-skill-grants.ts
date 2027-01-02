import { assistantLimits, type Source } from '../shared.ts'
import { environmentPlugin } from './integration-plugins.ts'
import { groupEnvironment, bindGroupEnvironment } from './group-environment.ts'
import type { LocalSkill } from '../team.ts'
import { groupIdPattern } from '../team.ts'
import { hash, key, type Store } from './store.ts'
import { groupEnabled } from './team-index.ts'
import { groupTarget } from './group-targets.ts'
import { discoverGroupSkills, type GroupSkill, type GroupSkillTurn } from './group-skills.ts'

export function grants(store: Store, bot: string) {
  return store.db
    .prepare('SELECT * FROM group_skill_grants WHERE bot=? ORDER BY name')
    .all(bot)
    .map((row) => ({
      name: String(row.name),
      digest: String(row.digest),
      revision: String(row.revision),
      excluded: JSON.parse(String(row.exceptions)) as string[],
    }))
}

// Catalog only. Never put the installed adapter's documentation or script
// in the map of Markdown pages handed to a group turn.
export async function grantableSkills(home: string, requested?: Set<string>) {
  const skills = await discoverGroupSkills(home, requested)
  const p = environmentPlugin
  if (p && (!requested || requested.has(p.skill))) {
    const binding = await groupEnvironment(home)
    if (binding)
      skills.set(p.skill, {
        name: p.skill,
        description: '',
        source: '',
        pages: new Map(),
        digest: binding.digest,
      })
  }
  return skills
}

export function skillCatalog(store: Store, bot: string, skills: Map<string, GroupSkill>) {
  const saved = new Map(grants(store, bot).map((g) => [g.name, g]))
  const env = environmentPlugin?.skill
  const names = [...new Set([...skills.keys(), ...saved.keys()])].sort()
  if (env && (environmentPlugin?.allowNative || names.includes(env))) {
    if (names.includes(env)) names.splice(names.indexOf(env), 1)
    names.unshift(env)
  }
  return names.map((name): LocalSkill => {
    const skill = skills.get(name)
    const record = saved.get(name)
    const grant = record?.digest === 'off' ? undefined : record
    return {
      name,
      ...(name === env
        ? { environment: { label: environmentPlugin?.label ?? name, verified: !!skill, saved: !!grant } }
        : {}),
      description: skill?.description ?? '',
      source: skill?.source ?? '',
      digest: skill?.digest,
      references: skill ? Math.max(0, skill.pages.size - 1) : 0,
      excluded: record?.excluded ?? [],
      status: !skill
        ? 'missing'
        : !grant
          ? 'available'
          : grant.digest === skill.digest
            ? 'granted'
            : 'changed',
    }
  })
}

export function saveGrant(
  store: Store,
  bot: string,
  name: string,
  digest: string,
  excluded: string[],
  revision = key(),
) {
  if (name === environmentPlugin?.skill) {
    const prior = store.db
      .prepare('SELECT revision FROM group_skill_grants WHERE bot=? AND name=?')
      .get(bot, name)
    if (prior?.revision !== revision) store.db.prepare('DELETE FROM group_targets WHERE bot=?').run(bot)
  }
  store.db
    .prepare(
      `INSERT INTO group_skill_grants (bot,name,digest,exceptions,revision) VALUES(?,?,?,?,?)
    ON CONFLICT(bot,name) DO UPDATE SET digest=excluded.digest,exceptions=excluded.exceptions,revision=excluded.revision`,
    )
    .run(bot, name, digest, JSON.stringify(excluded.sort()), revision)
}

// A temporary exclusion invalidates outstanding deliveries even after re-enabling.
// Changing another room's exceptions must leave this room's active turn alone.
export function expireGroupSkills(store: Store, bot: string, rooms: string[] | null) {
  if (!rooms) store.db.prepare('DELETE FROM group_targets WHERE bot=?').run(bot)
  else
    for (const room of rooms)
      store.db.prepare('DELETE FROM group_targets WHERE bot=? AND chat=?').run(bot, room)
  const put = store.db.prepare('INSERT OR REPLACE INTO group_skill_epochs VALUES(?,?,?)')
  for (const chat of rooms ?? ['*']) put.run(bot, chat === '*' ? '*' : hash(chat), key())
}

function allowed(store: Store, bot: string, chat: string) {
  if (!groupIdPattern.test(chat)) return []
  const settings = store.db
    .prepare("SELECT * FROM team_group_defaults WHERE bot=? AND kind='skill'")
    .get(bot)
  if (!settings?.enabled || JSON.parse(String(settings.exceptions)).includes(chat)) return []
  return grants(store, bot)
    .filter((g) => g.digest !== 'off' && !g.excluded.includes(chat))
    .map(({ name, digest, revision }) => ({ name, digest, revision }))
}

export function groupSkillPin(store: Store, bot: string, chat: string, rows = allowed(store, bot, chat)) {
  if (!rows.length) return
  const epochs = store.db
    .prepare("SELECT epoch FROM group_skill_epochs WHERE bot=? AND scope IN ('*',?) ORDER BY scope")
    .all(bot, hash(chat))
  return hash(JSON.stringify([rows, epochs]))
}

export async function groupSkillTurn(
  store: Store,
  home: string,
  bot: string,
  chat: string,
  valid: () => boolean,
  event?: Source,
): Promise<GroupSkillTurn | undefined> {
  const current = () => store.bots.get(bot)
  const active = () => {
    const item = current()
    return !!item?.enabled && item.backend === 'personal' && groupEnabled(item, chat) && valid()
  }
  if (!active()) return
  const rows = allowed(store, bot, chat)
  if (!rows.length) return
  const pin = groupSkillPin(store, bot, chat, rows)
  const check = () => active() && pin === groupSkillPin(store, bot, chat)
  const wanted = new Map(rows.map((g) => [g.name, g.digest]))
  const folders = await discoverGroupSkills(home, new Set(wanted.keys()))
  const skills = new Map([...folders].filter(([name, skill]) => wanted.get(name) === skill.digest))
  const digest = environmentPlugin && wanted.get(environmentPlugin.skill)
  let environment: GroupSkillTurn['environment']
  if (
    digest &&
    event?.platform === 'feishu' &&
    event.group &&
    event.chat === chat &&
    event.mention &&
    check()
  ) {
    const item = current()
    if (item) {
      const target = groupTarget(
        store,
        item,
        event,
        groupSkillPin(
          store,
          bot,
          chat,
          rows.filter((r) => r.name === environmentPlugin?.skill),
        )!,
      )
      environment = await bindGroupEnvironment(
        home,
        digest,
        event.text,
        check,
        assistantLimits(item),
        target,
        hash(JSON.stringify([bot, chat])),
      )
    }
  }
  if ((!skills.size && !environment) || !check()) return
  return {
    skills,
    environment,
    valid: () => check() && (!environment || environment.valid()),
    used: new Set(),
  }
}
