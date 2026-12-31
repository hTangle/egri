import type { Bot, Member, Source } from '../shared.ts'
import type { Hub } from './hub.ts'
import type { Conversation } from './store.ts'
import { isGroup } from './agent-memory.ts'
import { ownerReviewRoute } from './code/private-review.ts'
import { hash } from './store.ts'

// Only explicit commands bypass normal inference.
export function activityCommand(text: string) {
  return ['!activity', '!最近活动', '!工作动态'].includes(text.trim().toLowerCase())
}

function owner(user?: Member) {
  return user?.enabled && user.role === 'admin' && user.id === 'admin'
}

// Only project fixed categories. Never return a message, title, ID, path,
// recipient, tool argument or model-provided status as part of the report.
function report(hub: Hub, bot: Bot) {
  const store = hub.store
  const code = hub.native?.runtime.activeCounts()
  const rows = store.db
    .prepare(
      `
    SELECT json_extract(m.json,'$.time') AS stamp,
      CASE WHEN json_extract(s.json,'$.groupRoom') OR json_extract(s.json,'$.groupOrigin') OR json_extract(s.json,'$.links[0].group') THEN '群聊'
           WHEN json_extract(m.json,'$.source')='feishu' THEN '飞书私聊' ELSE '工作台' END AS channel,
      CASE WHEN json_extract(m.json,'$.mrReview') THEN '代码评审'
           WHEN json_extract(m.json,'$.imageIds[0]') IS NOT NULL THEN '图片分析'
           WHEN json_extract(m.json,'$.codeVersion') IS NOT NULL THEN '项目问答'
           WHEN json_extract(n.json,'$.groupActivity')='write' THEN '写入申请'
           WHEN json_extract(m.json,'$.memory.saved') IS NOT NULL OR json_extract(m.json,'$.memory.state')='forgotten' THEN '记忆更新'
           WHEN json_extract(n.json,'$.dispatchReceipt') THEN '编程派发'
           WHEN json_extract(n.json,'$.groupActivity')='summary' THEN '讨论总结'
           ELSE '咨询' END AS kind,
      json_extract(n.json,'$.role') AS result
    FROM sessions s JOIN messages m ON s.id=m.session
    LEFT JOIN messages n ON n.seq=(SELECT min(a.seq) FROM messages a WHERE a.session=m.session AND a.seq>m.seq)
    WHERE json_extract(s.json,'$.bot')=? AND json_extract(m.json,'$.role')='user'
    AND json_extract(n.json,'$.ownerActivity') IS NULL AND json_extract(n.json,'$.ownerConfig') IS NULL
    AND json_extract(m.json,'$.time')>=? ORDER BY m.seq DESC LIMIT 6
  `,
    )
    .all(bot.id, Date.now() - 86400000)
  const running = store.sessions.jobs().filter((s) => s.bot === bot.id).length
  const pending = store.groupPending(bot.id)
  return [
    '管理员私密 · 最近 24 小时',
    '正在处理 ' + running + ' 项 · 待审核 ' + pending + ' 项',
    ...(code && code.running
      ? ['编程会话执行中 ' + code.running + ' 个 · 后台任务 ' + code.background + ' 项']
      : []),
    ...(rows.length
      ? rows.map((r) => {
          const stamp = new Date(Number(r.stamp)).toLocaleTimeString('zh-CN', {
            hour12: false,
            hour: '2-digit',
            minute: '2-digit',
          })
          return [
            stamp,
            r.channel,
            r.kind,
            r.result === 'assistant' ? '已处理' : r.result === 'error' ? '未完成' : '待处理',
          ].join(' · ')
        })
      : ['暂无咨询记录。']),
    '仅列最近 6 项，不展示对话内容。',
  ].join('\n')
}

export function webActivity(hub: Hub, user: Member, s: Conversation) {
  const bot = s.bot && hub.store.bots.get(s.bot)
  if (
    !hub.demo &&
    owner(user) &&
    s.owner === user.id &&
    bot &&
    bot.enabled &&
    !s.archived &&
    !s.inbox &&
    !s.links.length &&
    !s.code &&
    !s.codeVersion &&
    !isGroup(s)
  )
    return report(hub, bot)
}

// This is a direct, non-replayable response to a live event. In particular,
// never use an event-supplied chat ID or an ordinary assistant outbox job.
export async function privateActivity(hub: Hub, e: Source, live: () => boolean) {
  if (
    hub.demo ||
    e.platform !== 'feishu' ||
    e.group ||
    e.mention ||
    e.addressed ||
    e.root ||
    e.threadId ||
    e.parent ||
    e.imageKeys ||
    !live()
  )
    return
  const user = hub.store.accounts.get('admin')
  const bot = hub.platformBots.feishu && hub.store.bots.get(hub.platformBots.feishu)
  const port = hub.topicPort?.('feishu')
  if (
    !user ||
    !owner(user) ||
    !user.ids.feishu ||
    user.ids.feishu !== e.sender ||
    !bot ||
    !bot.enabled ||
    (bot.policy && bot.policy !== 'auto') ||
    !port?.ownerReport
  )
    return
  await port.ownerReport(user.ids.feishu, report(hub, bot))
  return true
}

// Never restore a live delivery capability from a persisted event.
const active = new WeakMap<Source, () => boolean>()
export function liveActivitySource(e: Source, live: () => boolean) {
  active.set(e, live)
}

export function activityDelivery(hub: Hub, s: Conversation, e: Source) {
  const live = active.get(e)
  const origin = s.replyOrigin
  const to = s.replyTo
  if (!live?.() || !origin?.scope || !to || origin.sender !== hash(e.sender)) return
  const stillAllowed = () => {
    const current = hub.store.sessions.get(s.id)
    return !!(
      live() &&
      current &&
      current.bot === s.bot &&
      hub.outbox?.scope() === origin.scope &&
      ownerReviewRoute(hub, current, to, origin.sender)
    )
  }
  return () => privateActivity(hub, e, stillAllowed)
}
