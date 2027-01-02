import { tr } from './i18n.ts'
import { useState } from 'react'
import { CirclePlus, Trash2 } from 'lucide-react'
import {
  activityNames,
  brand,
  groupHistoryLimits,
  groupSummaryWindow,
  personalGroupDefaults,
  participationModes,
  participationPreview,
  participationSeconds,
  replyNames,
} from '../shared.ts'
import type { Bot, GroupPolicy, Rule } from '../shared.ts'
import { CopyButton, Paste, Toggle, useUI } from './ui.tsx'

type Editor = { bot: Bot; change: (bot: Bot) => void }

export function DefaultGroupSwitch({ bot, change }: Editor) {
  const rule = bot.defaultGroupRule ?? personalGroupDefaults()
  const enabled = rule.activity === 'mention'
  return (
    <div className="between">
      <strong>{tr('默认响应群内 @')}</strong>
      <Toggle
        label={tr('默认响应群内 @')}
        on={enabled}
        change={(on) =>
          change({
            ...bot,
            defaultGroupRule: {
              ...rule,
              activity: on ? 'mention' : 'quiet',
            },
          })
        }
      />
    </div>
  )
}

function PolicyFields({
  rule,
  personal,
  isDefault = false,
  update,
}: {
  rule: GroupPolicy
  personal: boolean
  isDefault?: boolean
  update: (patch: Partial<GroupPolicy>) => void
}) {
  const [sample, preview] = useState('')
  const active = rule.activity !== 'quiet'
  const prefix = isDefault ? tr('默认') : ''
  const level = rule.participation ?? 'off'
  const { days, limit } = groupSummaryWindow(rule)
  const seconds = participationSeconds(rule)
  const reply = (
    <label>
      {prefix}
      {tr('回复模式')}
      <select value={rule.reply} onChange={(e) => update({ reply: e.target.value as Rule['reply'] })}>
        {Object.entries(replyNames).map(([k, v]) => (
          <option key={k} value={k}>
            {tr(v)}
          </option>
        ))}
      </select>
    </label>
  )
  const interval = (
    <label>
      {prefix}
      {personal ? tr('额外限制主动分析间隔（秒）') : tr('最短回复间隔（秒，0 不限制）')}
      <input
        type="number"
        min="0"
        max="86400"
        value={rule.cooldown ?? 0}
        onChange={(e) => update({ cooldown: Number(e.target.value) })}
      />
    </label>
  )
  return (
    <>
      {!(personal && isDefault) && (
        <div className="between">
          <label>
            {prefix}
            {tr('活跃程度')}
            <select
              value={rule.activity}
              onChange={(e) => update({ activity: e.target.value as Rule['activity'] })}
            >
              {Object.entries(activityNames)
                .filter(([k]) => !personal || ['quiet', 'mention'].includes(k))
                .map(([k, v]) => (
                  <option key={k} value={k}>
                    {personal && k === 'mention' ? tr('响应群消息') : tr(v)}
                  </option>
                ))}
            </select>
          </label>
          {active && reply}
        </div>
      )}
      {personal && isDefault && active && reply}
      {personal && active && (
        <details>
          <summary>{tr('预览本规则')}</summary>
          <label>
            {tr('模拟一条未 @ 的文字消息')}
            <input
              value={sample}
              maxLength={2000}
              onChange={(e) => preview(e.target.value)}
              placeholder={tr('有人能帮忙看一下报错吗？')}
            />
          </label>
          <small>
            {tr('@ 时回答 ·')} {tr(replyNames[rule.reply])}
            {tr('回复。')}
            {sample &&
              (participationPreview(level, sample)
                ? tr('符合基础筛选，实际参与还需助手判断。')
                : level === 'off'
                  ? tr('不主动参与。')
                  : tr('未命中基础筛选，服务端还会检索语义相近的求助。'))}
            {tr('仅本地预览，不发送消息。')}
          </small>
        </details>
      )}
      {active && rule.reply === 'auto' && (
        <small>
          {tr(
            '智能体在回答时选择回复方式，无需额外调用模型。简单问答直接回复，需要持续跟进时开启话题。已有话题内的提问留在原话题。',
          )}
        </small>
      )}
      {rule.activity === 'keyword' && (
        <label>
          {prefix}
          {tr('触发关键词')}
          <input
            required
            maxLength={300}
            value={rule.keywords || ''}
            placeholder={tr('多个词用逗号分隔')}
            onChange={(e) => update({ keywords: e.target.value })}
          />
        </label>
      )}
      {personal && active && (
        <>
          <label>
            {prefix}
            {tr('主动参与程度')}
            <select
              value={level}
              onChange={(e) => update({ participation: e.target.value as Rule['participation'] })}
            >
              {Object.entries(participationModes).map(([key, label]) => (
                <option value={key} key={key}>
                  {tr(label)}
                </option>
              ))}
            </select>
          </label>
          <small>
            {tr('@ 提问优先回复，不受主动参与间隔限制。')}
            {level !== 'off' && (
              <>
                {tr('未 @ 时，每群至少间隔')}{' '}
                {seconds % 60 === 0 ? seconds / 60 + tr(' 分钟') : seconds + tr(' 秒')}{' '}
                {tr('分析一次。本地筛选候选，助手在回答时判断是否参与。需要飞书推送普通群消息。')}
              </>
            )}
          </small>
          <label className="check">
            <input
              type="checkbox"
              checked={!!rule.groupContext}
              onChange={(e) => update({ groupContext: e.target.checked })}
            />
            {isDefault ? tr('读取近期讨论，支持群聊总结') : tr('读取本群近期讨论')}
          </label>
          {rule.groupContext && (
            <>
              <small>
                {tr(
                  '普通问答和主动参与只读近 24 小时，最多 30 条。被 @ 总结时按以下上限向前查找，可包含入群前的可见文字。话题内只读本话题。',
                )}
              </small>
              <div className="between">
                <label>
                  {prefix}
                  {tr('总结回看天数')}
                  <input
                    type="number"
                    min="1"
                    max={groupHistoryLimits.days}
                    required
                    value={days || ''}
                    onChange={(e) => update({ summaryDays: Number(e.target.value) })}
                  />
                </label>
                <label>
                  {prefix}
                  {tr('总结消息条数')}
                  <input
                    type="number"
                    min="1"
                    max={groupHistoryLimits.messages}
                    required
                    value={limit || ''}
                    onChange={(e) => update({ summaryLimit: Number(e.target.value) })}
                  />
                </label>
              </div>
              <small>
                {tr('最多')} {groupHistoryLimits.days} {tr('天、')}
                {groupHistoryLimits.messages} {tr('条，两者先到为止。选中的文字会交给模型。')}
                {limit > 30 && tr('较早的消息会和近期讨论一起交给助手，一次分析并标明出处。')}
                {tr(
                  '需飞书群消息读取权限。@ 时可读取引用的图片，或按提问者要求读取其 5 分钟内发的最近一条图片消息。',
                )}
              </small>
            </>
          )}
          <label className="check">
            <input
              type="checkbox"
              checked={!!rule.memory}
              onChange={(e) => update({ memory: e.target.checked })}
            />
            {prefix}
            {tr('群聊记忆')}
          </label>
          <small>
            {tr(
              '在本机保存话题摘要、决定和待办。开启群上下文后也会记下已核实的仓库、版本和相对路径。助手按需检索、更新、合并和遗忘，不按数量或时间自动清理。关闭记忆并保存会清除对应记录。',
            )}
          </small>
        </>
      )}
      {active &&
        (!personal || level !== 'off') &&
        (personal && isDefault ? (
          <details className="group-options">
            <summary>{tr('主动参与频率设置')}</summary>
            {interval}
          </details>
        ) : (
          interval
        ))}
    </>
  )
}

export function GroupRules({ bot, change }: Editor) {
  const { data } = useUI()
  const personal = bot.backend === 'personal'
  const policy: GroupPolicy =
    bot.defaultGroupRule ?? (personal ? personalGroupDefaults() : { activity: 'quiet', reply: 'chat' })
  const botId = data.connections?.feishu.bot
  function add() {
    const rule: Rule = {
      ...policy,
      platform: 'feishu',
      chat: '',
      activity: policy.activity === 'quiet' ? 'mention' : 'quiet',
    }
    change({ ...bot, rules: [...bot.rules, rule] })
  }
  function update(index: number, patch: Partial<Rule>) {
    change({ ...bot, rules: bot.rules.map((rule, i) => (i === index ? { ...rule, ...patch } : rule)) })
  }
  return (
    <>
      <section className="group default-group">
        {personal ? <DefaultGroupSwitch bot={bot} change={change} /> : <h4>{tr('默认群规则')}</h4>}
        <p>
          {tr('适用于当前和以后加入的所有群，单独设置的群除外。')}
          {personal && policy.activity === 'quiet' && tr('默认静默，不主动参与。')}
        </p>
        {personal && policy.activity === 'mention' && (
          <small>
            {tr(
              '全群成员无需绑定即可 @ 提问，使用你的 Claude Code 额度。仅工作台管理员可申请写入，需你审核。',
            )}
          </small>
        )}
        {!personal && (
          <small>{tr('仅已授权成员可提问，回复对群内所有人可见。疑问句按常用疑问词或问号匹配。')}</small>
        )}
        <PolicyFields
          rule={policy}
          personal={personal}
          isDefault
          update={(patch) => change({ ...bot, defaultGroupRule: { ...policy, ...patch } })}
        />
        {botId && botId !== bot.id && <small>{tr('当前飞书由其他智能体处理，切换后生效。')}</small>}
      </section>
      <section className="group-exceptions">
        <div className="between">
          <h4>
            {tr('单独设置')}
            {bot.rules.length ? ' · ' + bot.rules.length : tr('（可选）')}
          </h4>
          <button
            className="btn"
            type="button"
            onClick={add}
            disabled={bot.rules.length >= 200 || bot.rules.some((r) => !r.chat.trim())}
          >
            <CirclePlus />
            {bot.rules.length >= 200 ? tr('已达 200 条上限') : tr('添加例外')}
          </button>
        </div>
        <p className="muted">
          {tr('只在某个群需要不同规则时添加。')}
          {bot.rules.length > 0 && tr('删除例外后，该群跟随默认规则。')}
        </p>
      </section>
      {bot.rules.map((rule, i) => (
        <div className="group" key={i}>
          <div className="between">
            <input
              required
              maxLength={160}
              autoFocus={!rule.chat}
              value={rule.chat}
              aria-label={tr('飞书群 ID')}
              placeholder={tr('群 ID')}
              onChange={(e) => update(i, { chat: e.target.value })}
            />
            <button
              className="icon"
              title={tr('删除例外，恢复默认规则')}
              type="button"
              onClick={() => change({ ...bot, rules: bot.rules.filter((_, j) => j !== i) })}
            >
              <Trash2 size={16} />
            </button>
          </div>
          {!rule.chat.trim() && (
            <small>
              {tr('在目标群 @ 机器人发送')} <code>!id</code> {tr('获取群 ID。')}
            </small>
          )}
          <PolicyFields rule={rule} personal={personal} update={(patch) => update(i, patch)} />
        </div>
      ))}
      {personal ? (
        <details className="group-options">
          <summary>{tr('在飞书中设置单个群')}</summary>
          <p className="muted">
            {tr('用本人账号在目标群 @ 机器人发送指令。关闭或启用仅影响本群，恢复默认会移除本群例外。')}
          </p>
          {[
            '!启用群助手',
            '!关闭群助手',
            '!恢复默认',
            '!群规则',
            '!仅被提及',
            '!低度参与',
            '!引用回复',
            '!自动回复',
          ].map((command) => (
            <div className="between" key={command}>
              <code>{command}</code>
              <CopyButton text={command} />
            </div>
          ))}
        </details>
      ) : (
        bot.id && (
          <details className="group-options">
            <summary>{tr('在飞书中设置单个群')}</summary>
            <p className="muted">
              {tr(
                '管理员在群里 @ 机器人发送以下指令。触发方式可选 quiet、mention、smart、all，回复模式可选 auto、chat、thread。',
              )}
            </p>
            <Paste value={brand.groupCommand + ' ' + bot.id + ' mention auto'} />
          </details>
        )
      )}
    </>
  )
}
