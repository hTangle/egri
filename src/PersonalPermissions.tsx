import { tr } from './i18n.ts'
import { AssistantCapabilities } from './AssistantCapabilities.tsx'
import { ShieldCheck, Users } from 'lucide-react'
import { participationModes, type Bot, type GroupPolicy } from '../shared.ts'
import { DefaultGroupSwitch } from './GroupRules.tsx'
import { Badge, Toggle, useUI } from './ui.tsx'
import type { ReactNode } from 'react'

function summary(rule: GroupPolicy) {
  return [
    tr(participationModes[rule.participation ?? 'off']),
    rule.memory && tr('群记忆已开启'),
    rule.groupContext ? tr('读取近期讨论') : rule.memory ? tr('不读取近期讨论') : tr('只看当前问题'),
  ]
    .filter(Boolean)
    .join(' · ')
}
function groupNotice(bot: Bot, attached: boolean, online: boolean) {
  if (!bot.enabled) return tr('请先在「基础配置」启用智能体。')
  if (bot.policy === 'paused') return tr('平台回复已暂停，请在「基础配置」切换到自动回复。')
  if (bot.policy === 'draft') return tr('当前只在工作台生成草稿，不会自动回复到群里。')
  if (!attached) return tr('请在「平台接入」选择此助手处理飞书消息。')
  if (!online) return tr('飞书尚未连接，连接后群规则才会生效。')
}

export function PersonalPermissions({
  bot,
  canManage,
  change,
  showRules,
  children,
}: {
  bot: Bot
  canManage: boolean
  change: (bot: Bot) => void
  showRules: () => void
  children?: ReactNode
}) {
  const { data } = useUI()
  const groups = bot.rules.filter((r) => r.chat.trim() && r.activity === 'mention')
  const byDefault = bot.defaultGroupRule?.activity === 'mention'
  const attached = !!bot.id && data.connections?.feishu.bot === bot.id
  const notice = groupNotice(bot, attached, data.platforms.feishu === 'online')
  return (
    <div className="personal-permissions">
      {canManage && <AssistantCapabilities bot={bot} change={change} />}
      {children}
      <section>
        <div className="between">
          <h4>
            <Users />
            {tr('飞书群问答')}
          </h4>
          <Badge state={byDefault || groups.length ? 'ok' : 'warn'}>
            {byDefault
              ? tr('默认开启')
              : groups.length
                ? tr('已启用 {0} 个群', groups.length)
                : tr('尚未启用任何群')}
          </Badge>
        </div>
        <p>{tr('开启后，群成员无需绑定即可 @ 提问，使用你的 Claude Code 额度。')}</p>
        {!canManage ? (
          <p>{tr('请由所有者在本机工作台管理群规则。')}</p>
        ) : (
          <>
            {notice && <p className="group-notice">{notice}</p>}
            <DefaultGroupSwitch bot={bot} change={change} />
            <small>
              {tr('适用于当前和以后加入的群，单独设置的群除外。')}
              {byDefault && summary(bot.defaultGroupRule!)}
            </small>
            {bot.rules.map(
              (rule, index) =>
                rule.chat.trim() && (
                  <div className="between group-access" key={index}>
                    <div>
                      <code>{rule.chat}</code>
                      <small>{rule.activity === 'quiet' ? tr('静默') : summary(rule)}</small>
                    </div>
                    <Toggle
                      label={tr('群问答 {0}', rule.chat)}
                      on={rule.activity === 'mention'}
                      change={(enabled) =>
                        change({
                          ...bot,
                          rules: bot.rules.map((r, i) =>
                            i === index ? { ...r, activity: enabled ? 'mention' : 'quiet' } : r,
                          ),
                        })
                      }
                    />
                  </div>
                ),
            )}
            <button className="btn" type="button" onClick={showRules}>
              {tr('设置群规则')}
            </button>
          </>
        )}
      </section>
      <section>
        <div className="between">
          <h4>
            <ShieldCheck />
            {tr('群内写入')}
          </h4>
          <Badge state="gray">{tr('仅管理员可申请')}</Badge>
        </div>
        <p>
          {tr('群聊不能执行命令。仅已绑定的工作台管理员可用')} <code>!write</code>{' '}
          {tr('申请修改。你在工作台审核后，还需手动发送开发草稿才会执行。')}
        </p>
      </section>
    </div>
  )
}
