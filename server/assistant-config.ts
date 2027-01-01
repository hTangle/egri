import { environmentPlugin } from './integration-plugins.ts'
import { grantableSkills, grants, skillCatalog } from './group-skill-grants.ts'
import { homedir, tmpdir } from 'node:os'
import { discoverSkills, skillSources } from './assistant-skills.ts'
import { nativeEnvironmentScript } from './environment-skill.ts'
import { sandboxProgram, localQuery } from './assistant-query.ts'
import { availableProjects } from './assistant-reads.ts'
import { assistantLimits, assistantTools, searchWindow, type AssistantHost } from '../shared.ts'
import type { Bot, Message, Source } from '../shared.ts'
import type { Hub } from './hub.ts'
import { hash, type Conversation } from './store.ts'
import { ownerReviewRoute } from './code/private-review.ts'
import { validBotModel } from './model-id.ts'
import { isGroup, privateMode } from './agent-memory.ts'

export async function assistantHost(
  hub: Hub,
  agents: string[],
  dispatchModel?: string,
  botId?: string,
): Promise<AssistantHost> {
  const ready = !!hub.personal && !hub.demo
  const reads = ready && !!hub.personalRoots
  const home = homedir()
  const { names, environmentSkill } = await discoverSkills(
    home,
    reads ? (await skillSources(home)).dirs : [],
  )
  let environment: AssistantHost['environment'] = environmentPlugin ? 'unavailable' : 'disabled'
  if (environmentSkill) {
    try {
      environment = nativeEnvironmentScript(environmentSkill)
        ? environmentPlugin?.transport === 'skill'
          ? 'skill'
          : 'native'
        : 'strict'
    } catch {
      environment = 'changed'
    }
  }
  let groupSkills: AssistantHost['groupSkills']
  if (botId && hub.groupSkillHome && hub.store.bots.get(botId)?.backend === 'personal') {
    const saved = grants(hub.store, botId)
    const skills = saved.length
      ? await grantableSkills(hub.groupSkillHome, new Set(saved.map((g) => g.name)))
      : new Map()
    const catalog = skillCatalog(hub.store, botId, skills).filter(
      (item) => !item.environment || item.environment.saved,
    )
    groupSkills = {
      granted: catalog.filter((item) => item.status === 'granted').length,
      invalid: catalog.filter((item) => item.status === 'missing' || item.status === 'changed').length,
    }
  }
  const bound = !!hub.store.accounts.get('admin')?.ids.feishu
  // A binary can exist even if this account cannot start a sandbox.
  let sandbox = false
  if (reads && sandboxProgram()) {
    try {
      sandbox = (await localQuery('printf ready', [], AbortSignal.timeout(3000), tmpdir())) === 'ready'
    } catch {
      // Do not return OS errors or try to run a command outside the sandbox.
    }
  }
  return {
    ready,
    bound,
    dispatchModel: dispatchModel && validBotModel(dispatchModel) ? dispatchModel : undefined,
    groups: !!hub.readGroup,
    groupSkills,
    reads,
    sandbox,
    projects: availableProjects(hub.personalRoots ?? []).length,
    skills: names.size,
    environment,
    memory: hub.personalMemory,
    dispatch: reads && !!hub.native && bound && !!hub.topicPort?.('feishu')?.privateCard && !!agents.length,
    agents,
    schedules: ready && !!hub.native && bound,
  }
}

export const configReceipt = '配置详情仅在管理员本人私聊中展示。'

// Generate a fixed projection locally. The model cannot select fields or a
// recipient. Only the binding, never the report, enters memory or the outbox.
function config(hub: Hub, s: Conversation, web: boolean) {
  const owner = hub.store.accounts.get('admin')
  const bot = s.bot && hub.store.bots.get(s.bot)
  if (
    hub.demo ||
    !owner?.enabled ||
    owner.role !== 'admin' ||
    s.owner !== owner.id ||
    !bot ||
    !bot.enabled ||
    bot.backend !== 'personal' ||
    !hub.canRead(owner, s) ||
    s.archived ||
    s.scheduleId ||
    s.agent ||
    s.code ||
    s.codeVersion ||
    isGroup(s)
  )
    return
  if (web && (s.inbox || s.links.length || s.replyTo)) return
  const model = web && s.botModel ? s.botModel.id : bot.model
  const mode = hub.personalMemory ? privateMode(bot) : 'off'
  const limits = assistantLimits(bot)
  const tools = assistantTools(bot)
  const text = [
    '管理员私密 · 个人助手',
    '执行端　Claude Code',
    '请求模型　' + (model && validBotModel(model) ? model : '跟随本机默认设置'),
    '私聊记忆　' + ({ auto: '自动', manual: '手动', off: '关闭' } as const)[mode],
    '本人私人工具授权　' +
      (hub.personalRoots
        ? [
            tools.bash && '只读 Bash',
            tools.skills && '技能',
            environmentPlugin && tools.environment && '环境查询',
            tools.dispatch && (web ? '编程派发与自动验证' : '编程派发与评审'),
            !web && tools.schedules && '定时任务管理',
          ]
            .filter(Boolean)
            .join('、') || '已关闭'
        : '未启用'),
    '连续无进展上限　' + limits.idleMinutes + ' 分钟（不限制咨询总时长）',
    '本机 Bash 连续无输出　' + limits.bashSeconds + ' 秒 · 查询返回最多 ' + limits.toolChars + ' 字符',
    '咨询上下文　最多 ' +
      limits.historyMessages +
      ' 条（含本条），旧消息最多 ' +
      limits.historyChars +
      ' 字符',
    '同会话历史检索　' + (searchWindow(limits) ? '最近 ' + searchWindow(limits) + ' 条' : '关闭'),
    '群聊讨论摘录　每次最多 ' +
      limits.groupChars +
      ' 字符，单条最多 ' +
      limits.groupLineChars +
      ' 字符，受群规则限制',
    ...(['owner', 'group', 'scheduled'] as const).map((scope) => {
      const grant =
        scope === 'owner' && bot.privateTools === false ? undefined : bot.assistantNetwork?.[scope]
      return (
        { owner: '本人', group: '群聊', scheduled: '定时执行' }[scope] +
        '　' +
        [
          grant?.search && '网页搜索',
          grant?.fetch && '网页阅读',
          'MCP ' + (grant?.servers.reduce((n, s) => n + s.tools.length, 0) ?? 0) + ' 项',
        ]
          .filter(Boolean)
          .join('、')
      )
    }),
    '本机 Bash 仅本人直接咨询可用，禁止写入。联网' +
      (bot.assistantNetwork?.bash && tools.bash ? '已开启' : '已关闭') +
      '。环境只读查询需你在当条消息中提供唯一环境 ID。网页明确指定项目的开发请求自动派发，私聊首次启动需批准。写入和命令仍受工具权限约束。',
    '代码引用只展示项目名、相对路径和已核实的行号。',
    '这里显示工作台的请求配置，实际供应商以网关路由为准。',
  ].join('\n')
  return { text, key: hash(JSON.stringify([s.id, bot.id, web, text])) }
}

export function configForTurn(
  hub: Hub,
  initial: Conversation,
  bot: Bot,
  question: Message,
  event?: Source,
) {
  if (
    bot.backend !== 'personal' ||
    question.role !== 'user' ||
    question.imageIds ||
    question.mrReview ||
    initial.scheduleId ||
    initial.privateTurn?.quoted ||
    initial.holdReply
  )
    return
  const s = hub.store.sessions.get(initial.id)
  if (
    !s ||
    !s.job ||
    s.job !== initial.job ||
    s.status !== 'running' ||
    s.bot !== bot.id ||
    hub.store.history(s.id, 1)[0]?.id !== question.id ||
    JSON.stringify(s.links) !== JSON.stringify(initial.links)
  )
    return
  if (question.source === 'web' && !event && !initial.inbox && !initial.links.length)
    return config(hub, s, true)?.key
  const origin = s.replyOrigin
  if (
    question.source !== 'feishu' ||
    !s.replyTo ||
    !origin?.scope ||
    origin.scope !== hub.outbox?.scope() ||
    JSON.stringify(origin) !== JSON.stringify(initial.replyOrigin) ||
    !ownerReviewRoute(hub, s, s.replyTo, origin.sender)
  )
    return
  if (event) {
    if (
      event.platform !== 'feishu' ||
      event.group ||
      event.root ||
      event.parent ||
      event.threadId ||
      event.addressed ||
      event.mention ||
      event.imageKeys ||
      event.chat !== s.replyTo.chat ||
      hash(event.sender) !== origin.sender
    )
      return
  } else if (!s.privateTurn || s.privateTurn.quoted || s.privateTurn.question !== question.id) return
  return config(hub, s, false)?.key
}

export function privateConfigCard(hub: Hub, s: Conversation, binding: string) {
  const report = config(hub, s, false)
  const owner = hub.store.accounts.get('admin')?.ids.feishu
  if (owner && report?.key === binding) return { owner, text: report.text }
}

export function webConfigMessages(hub: Hub, s: Conversation, messages: Message[]) {
  if (!messages.some((m) => m.ownerConfig)) return messages
  const report = config(hub, s, true)
  if (!report) return messages
  return messages.map((m) =>
    m.ownerConfig
      ? { ...m, body: report.key === m.ownerConfig ? report.text : '配置已变更，请重新询问。' }
      : m,
  )
}
