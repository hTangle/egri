import { dateLocale, tr } from './i18n.ts'
import { timeoutDefaults } from '../timeouts.ts'
import { SlidersHorizontal } from 'lucide-react'
import {
  assistantBounds,
  assistantDefaults,
  assistantLimits,
  groupHistoryLimits,
  searchWindow,
  type EffectiveLimits,
  type Bot,
} from '../shared.ts'
import { useUI } from './ui.tsx'
import { AssistantNetworkPanel } from './AssistantNetwork.tsx'
import { AssistantToolPanel } from './AssistantTools.tsx'
import './assistant-capabilities.css'

const fields = [
  ['bashSeconds', 'Bash 无进展', '秒', '每条本机只读命令'],
  ['toolChars', '工具输出长度', '字符', '单次 Bash 或 Environment 查询'],
  ['historyMessages', '上下文消息数', '条', '按消息计，含本次提问'],
  ['historyChars', '历史上下文长度', '字符', '填 0 不带旧消息'],
  ['groupChars', '群聊历史总长度', '字符', '每轮摘录的讨论正文'],
  ['groupLineChars', '群聊单条长度', '字符', '每条历史消息的正文'],
  ['searchMessages', '历史检索范围', '条', '同会话内查找，填 0 关闭'],
  ['idleMinutes', '连续无进展超时', '分钟', '网页、私聊、群聊和定时执行'],
] as const
export function AssistantCapabilities({ bot, change }: { bot: Bot; change: (next: Bot) => void }) {
  const limits = assistantLimits(bot)
  const { data } = useUI()
  const saved = data.bots.find((b) => b.id === bot.id)
  const live = assistantLimits(saved ?? {})
  const update = (next: EffectiveLimits) => {
    const count = next.historyMessages
    change({
      ...bot,
      assistantLimits: next,
      context:
        count === 1
          ? 'current'
          : count === 5
            ? 'short'
            : count === assistantDefaults.historyMessages
              ? 'standard'
              : undefined,
    })
  }
  return (
    <>
      <section>
        <div className="between">
          <h4>
            <SlidersHorizontal />
            {tr('执行与上下文')}
          </h4>
          <button type="button" className="link" onClick={() => update({ ...assistantDefaults })}>
            {tr('恢复默认值')}
          </button>
        </div>
        <div className="capability-fields">
          {fields.map(([key, name, unit, hint]) => {
            const { min, max } = assistantBounds[key]
            const value = limits[key]
            const invalid = !Number.isInteger(value) || value < min || value > max
            return (
              <label key={key}>
                <strong>{tr(name)}</strong>
                <small>{tr(hint)}</small>
                <span>
                  <input
                    type="number"
                    required
                    min={min}
                    max={max}
                    step={1}
                    inputMode="numeric"
                    aria-label={tr(name)}
                    aria-invalid={invalid}
                    value={Number.isFinite(value) ? value : ''}
                    onChange={(e) => update({ ...limits, [key]: e.currentTarget.valueAsNumber })}
                  />
                  {tr(unit)}
                </span>
                <small className={invalid ? 'invalid' : ''}>
                  {invalid ? tr('请输入整数 ') : ''}
                  {min.toLocaleString(dateLocale())} – {max.toLocaleString(dateLocale())}
                  {saved && live[key] !== value && (
                    <b>
                      {' '}
                      {tr('· 当前')} {live[key].toLocaleString(dateLocale())}
                    </b>
                  )}
                </small>
              </label>
            )
          })}
        </div>
        <small>
          {tr(
            '咨询不设总时限。收到新的正文、思考或工具进展后重新计时，心跳和重试不续时。保存后从下一轮生效。',
          )}
        </small>
        <small>
          {searchWindow(limits)
            ? tr('在本会话最近 ') + searchWindow(limits) + tr(' 条内查找相关内容。')
            : tr('历史检索已关闭。')}
          {tr('上下文按需选取，不会每轮发满。仅当前问题、精简至 5 条及以下或历史长度为 0 时不检索。')}
        </small>
        {(limits.historyChars === 0 || limits.historyMessages === 1) && (
          <small>{tr('当前仅发送本轮问题，不附加历史对话。')}</small>
        )}
        {limits.bashSeconds >= limits.idleMinutes * 60 && (
          <small className="group-notice">
            {tr('命令产生新输出时会同时重置两项计时。持续无输出时，较短的时限先生效。')}
          </small>
        )}
        <details className="capability-policy">
          <summary>{tr('这些设置会影响什么？')}</summary>
          <ul>
            <li>{tr('只计算连续无进展的时间。命令持续产生新输出时可以一直执行。')}</li>
            <li>
              {tr(
                'Bash 和环境查询支持按页或关键词查看。超出回传长度时优先保留首尾和相关页。助手可在同一次查询中指定页码、每页长度、关键词和历史线索。',
              )}
            </li>
            <li>
              {tr(
                '私聊按最近对话和关键词相关性选取历史片段，优先保留近期更正。消息数包含当前问题，历史长度不含当前问题。历史不连续，长期记忆单独管理。',
              )}
            </li>
            <li>{tr('群聊摘录还受群规则限制。单条过长会被截短，总长度不足时可能遗漏较早的讨论。')}</li>
            <li>{tr('增加上下文或工具输出可能提高 Token 用量。延长无进展时限会让卡住的任务等待更久。')}</li>
          </ul>
        </details>
        <details className="capability-policy">
          <summary>{tr('查看固定限制与隐私保护')}</summary>
          <ul>
            <li>
              {tr('编程和评审不限总时长，连续')} {(data.timeouts ?? timeoutDefaults).codingIdleMinutes}{' '}
              {tr('分钟没有新的模型输出或工具进展时停止。可在「设置中心 → 超时设置」调整。')}
            </li>
            <li>
              {tr(
                'MCP 仅开放本轮已授权的工具。本机 Bash 命令最多 4,000 字符。单次查询的原始输出超过 512,000 字符时会中止，请缩小查询范围。返回结果会过滤疑似凭据，回复会隐藏本机路径。',
              )}
            </li>
            <li>
              {tr(
                '环境查询仅支持只读操作，沿用工具的无进展时限。私聊每次最多查询 300 行容器日志，群聊只返回日志统计。',
              )}
            </li>
            <li>
              {tr(
                '群聊开启近期讨论后，常规读取最近 24 小时、最多 30 条。历史摘录受上方两项群聊长度限制。 总结范围在「群规则」单独设置，最多',
              )}{' '}
              {groupHistoryLimits.days} {tr('天、')}
              {groupHistoryLimits.messages} {tr('条，每轮最多读取 6 页。')}
            </li>
            <li>
              {tr(
                '本机技能只载入可调用的说明，单份源文件最多 256,000 字节，私聊技能说明最多保留 24,000 字符。群内仅能查看已授权的技能说明和参考文档，不能运行脚本。',
              )}
            </li>
          </ul>
        </details>
      </section>
      <AssistantToolPanel bot={bot} saved={saved} change={change} />
      <AssistantNetworkPanel bot={bot} change={change} />
    </>
  )
}
