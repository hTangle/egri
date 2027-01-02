import { participationModes, replyNames, groupSummaryWindow, personalGroupDefaults } from '../shared.ts'
import type { Bot, GroupPolicy, Rule, Member, Source, GroupRequest } from '../shared.ts'
import { groupChannel, type GroupResult } from './group-reply.ts'
import type { Hub } from './hub.ts'
import type { Conversation } from './store.ts'
import { hash, key } from './store.ts'
import { candidate } from './group-participation.ts'
import { discuss } from './group-topics.ts'
import { groupInput, teamInput } from './team-index.ts'
import { groupSkillPin } from './group-skill-grants.ts'
import { credential } from './runtime/steps.ts'
import { platformAdmin } from './platform-access.ts'

const readOnly = '群内仅支持问答和总结。只有已绑定的工作台管理员可以提交写入申请。'
const writeCommand = /^!write(?:\s|$)/
export function groupRule(bot: Bot, chat: string): GroupPolicy | undefined {
  return bot.rules.find((r) => r.platform === 'feishu' && r.chat === chat) ?? bot.defaultGroupRule
}

const groupCommands = [
  '!启用群助手',
  '!关闭群助手',
  '!恢复默认',
  '!群规则',
  '!仅被提及',
  '!低度参与',
  '!引用回复',
  '!自动回复',
]
function manageGroup(hub: Hub, bot: Bot, chat: string, command: string, user?: Member) {
  if (user?.id !== 'admin' || user.role !== 'admin') return '仅工作台所有者可管理群助手。'
  const current = groupRule(bot, chat)
  const rules = bot.rules.filter((r) => r.chat !== chat)
  if (command === '!恢复默认') {
    hub.saveBot(user, { ...bot, rules })
    return bot.defaultGroupRule?.activity === 'mention'
      ? '本群已恢复默认规则，群成员可 @ 我提问。'
      : '本群已恢复默认规则，群问答未开启。'
  }
  if (command === '!群规则')
    return (
      (rules.length === bot.rules.length ? '默认规则' : '本群例外') +
      ' · ' +
      (current?.activity === 'mention'
        ? [
            '@ 必答',
            participationModes[current.participation ?? 'off'],
            replyNames[current.reply] + '回复',
            current.groupContext ? '可读近期讨论' : '不读近期讨论',
            current.memory ? '启用群记忆' : '关闭群记忆',
          ].join(' · ')
        : '已静默')
    )
  if (command !== '!启用群助手' && command !== '!关闭群助手') {
    if (current?.activity !== 'mention') return '请先启用本群助手。'
    if (rules.length >= 200) return '群规则已满，请在工作台管理。'
    const override: Rule = { ...current, platform: 'feishu', chat }
    if (command === '!仅被提及' || command === '!低度参与')
      override.participation = command === '!低度参与' ? 'low' : 'off'
    else override.reply = command === '!引用回复' ? 'quote' : 'auto'
    hub.saveBot(user, { ...bot, rules: [...rules, override] })
    return (
      '本群已调整 · ' +
      participationModes[override.participation ?? 'off'] +
      ' · ' +
      replyNames[override.reply]
    )
  }
  const enable = command === '!启用群助手'
  if (enable && current?.activity === 'mention') return '此群已启用。群成员可以 @ 我提问。'
  // A muted group must stay muted even if the default is enabled later.
  if (rules.length >= 200) return '群规则已满，请在工作台管理。'
  const override: Rule = {
    ...(current ?? personalGroupDefaults()),
    platform: 'feishu',
    chat,
    activity: enable ? 'mention' : 'quiet',
  }
  hub.saveBot(user, { ...bot, rules: [...rules, override] })
  if (!enable) return '本群助手已关闭。发送 !恢复默认 可重新跟随默认规则。'
  const { days, limit } = groupSummaryWindow(override)
  const context = override.groupContext
    ? `普通问答读取近 24 小时的可见文字，@ 总结最多回看 ${days} 天、${limit} 条。`
    : '不读取近期讨论。'
  return '本群已启用。全群成员可 @ 我提问。' + context + '仅管理员可申请写入，需所有者审核。'
}

// Public group traffic cannot act as the owner. The owner is used only for
// storing the isolated transcript and deciding who may review a request.
export function routeGroup(hub: Hub, e: Source, bot: Bot, user?: Member, live: () => boolean = () => true) {
  if (!bot.enabled) return
  const rule = groupRule(bot, e.chat)
  if (!e.mention && !candidate(bot, rule, e, hub.retrieval)) return
  const text = e.text.trim()
  if (e.mention && groupCommands.includes(text)) return manageGroup(hub, bot, e.chat, text, user)
  if (bot.policy === 'paused' || !rule || rule.activity === 'quiet') return
  if (bot.policy === 'draft' && text.startsWith('!')) return
  if (credential.test(text))
    return bot.policy === 'draft' ? undefined : '消息中可能含有凭据，请移除敏感信息后重新提问。'
  const applicant = platformAdmin(user, e.platform, e.sender) ? user?.id : undefined
  if (text === '!help')
    return (
      '可以 @ 我提问或总结讨论。' +
      (applicant ? '发送 !write 加具体需求可申请修改，需所有者审核。' : readOnly)
    )
  if (text.startsWith('!') && !writeCommand.test(text)) return '开发和审批指令不可在群里使用。' + readOnly
  if (!applicant && e.mention && writeCommand.test(text))
    return bot.policy === 'draft' ? undefined : readOnly
  const owner = hub.store.accounts.get('admin')
  if (!owner?.enabled || owner.role !== 'admin' || !hub.personal) return
  if (text.length > 32000) return '问题过长，请缩短到 32000 字以内。'
  const senderId = hash(e.sender)
  const repositoryPin = e.mention && hub.sharing?.groupPin(bot.id, senderId)
  return hub.groups.submit(bot, rule, e, async (signal) => {
    const skillPin = hub.groupSkillHome && groupSkillPin(hub.store, bot.id, e.chat)
    const valid = () => {
      const current = hub.store.bots.get(bot.id)
      const sender = hub.store.accounts.all().find((a) => a.ids.feishu === e.sender)
      return (
        !signal.aborted &&
        live() &&
        !!current?.enabled &&
        JSON.stringify(current.assistantNetwork?.group) === JSON.stringify(bot.assistantNetwork?.group) &&
        current.policy === bot.policy &&
        sender?.enabled !== false &&
        (platformAdmin(sender, e.platform, e.sender) ? sender?.id : undefined) === applicant &&
        hub.platformBots.feishu === bot.id &&
        repositoryPin === (e.mention && hub.sharing?.groupPin(bot.id, senderId)) &&
        skillPin === (hub.groupSkillHome && groupSkillPin(hub.store, bot.id, e.chat)) &&
        JSON.stringify(groupRule(current, e.chat)) === JSON.stringify(rule)
      )
    }
    if (!valid()) return
    let s = hub.store.sessions.group(bot.id, 'feishu', e.chat, owner.id, undefined, true)
    if (s?.job) return
    let ready: GroupResult | undefined
    if (!e.mention) {
      // Proactive analysis runs before a room or job exists. Discard the result
      // if a release changed the selected sources while the model was running.
      const lookup = () => groupInput(hub.store, bot, e.chat, text)
      const material = lookup()
      const result = await discuss({ hub, bot, rule, e, signal, valid, material })
      if (!result?.answer || !valid()) return
      if (JSON.stringify(material?.refs) !== JSON.stringify(lookup()?.refs)) return
      s = hub.store.sessions.group(bot.id, 'feishu', e.chat, owner.id, undefined, true)
      if (s?.job) return
      ready = result
    }
    if (!s) {
      s = hub.create(owner, { bot: bot.id, title: '飞书群 · ' + e.chat.slice(-10) })
      s.groupRoom = true
      s.inbox = 'feishu'
    }
    s.links = [groupChannel(e, rule.reply)]
    await hub.postGroup(s, e, signal, valid, ready)
  })
}

export function validReview(hub: Hub, row: GroupRequest) {
  const bot = hub.store.bots.get(row.bot)
  return !!(
    bot?.enabled &&
    hub.store.currentApplicant(row) &&
    bot.backend === 'personal' &&
    hub.platformBots.feishu === row.bot &&
    (!bot.policy || bot.policy === 'auto') &&
    groupRule(bot, row.chat)?.activity === 'mention' &&
    Date.now() - row.created < 7 * 86400000
  )
}
function requestWrite(hub: Hub, bot: Bot, e: Source, question: string): GroupResult {
  const applicant = hub.store.accounts.all().find((a) => platformAdmin(a, e.platform, e.sender))
  if (!applicant) return { answer: readOnly }
  if (!question) return { answer: '请在 !write 后写明要申请的修改内容。' }
  if (bot.policy === 'draft') return { answer: '草稿模式未提交写入申请。' }
  const pending = hub.store.pendingRequests()
  if (pending.length >= 100 || pending.filter((p) => p.chat === e.chat).length >= 20)
    return { answer: '待审核的申请已满，请联系所有者。' }
  const row: GroupRequest = {
    id: key(),
    bot: bot.id,
    chat: e.chat,
    sender: e.sender,
    applicant: applicant.id,
    question,
    created: Date.now(),
  }
  hub.store.groupRequests.put(row)
  hub.changed()
  return {
    groupActivity: 'write',
    answer: '已提交写入申请 ' + row.id + '，等待工作台所有者审核。尚未执行任何修改。',
  }
}

export async function answerGroup(
  hub: Hub,
  s: Conversation,
  bot: Bot,
  e: Source,
  signal: AbortSignal,
  allowed: (() => boolean) | undefined,
  progress: (step: string) => void,
  feedback?: import('./reply-progress.ts').ReplyProgress,
): Promise<GroupResult> {
  const rule = groupRule(bot, e.chat)
  const valid = () => {
    const current = hub.store.sessions.get(s.id)
    const config = hub.store.bots.get(bot.id)
    return (
      !signal.aborted &&
      allowed?.() !== false &&
      !!rule &&
      current?.job === s.job &&
      !!current?.groupRoom &&
      current.links[0]?.chat === e.chat &&
      hub.platformBots.feishu === bot.id &&
      !!config?.enabled &&
      JSON.stringify(config.assistantNetwork?.group) === JSON.stringify(bot.assistantNetwork?.group) &&
      config.policy === bot.policy &&
      JSON.stringify(groupRule(config, e.chat)) === JSON.stringify(rule)
    )
  }
  const question = e.text.trim()
  if (!rule || !valid()) return { error: '群授权已变化' }
  if (writeCommand.test(question)) return requestWrite(hub, bot, e, question.slice(6).trim())
  const result = await discuss({
    hub,
    bot,
    e,
    rule,
    signal,
    valid,
    progress,
    feedback,
    material: s.teamSources?.length ? teamInput(hub.store, s, bot, question, true) : undefined,
    job: s.job,
    session: s.id,
  })
  if (!result || !valid()) return { error: '群授权已变化' }
  if (result.writeIntent) return { ...requestWrite(hub, bot, e, question), usage: result.usage }
  return result
}
