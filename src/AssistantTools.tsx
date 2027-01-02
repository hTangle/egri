import { tr } from './i18n.ts'
import { useEffect, useState } from 'react'
import { RefreshCw, ShieldCheck } from 'lucide-react'
import {
  assistantTools,
  assistantToolDefaults,
  groupSummaryWindow,
  remoteAgents,
  type AssistantHost,
  type Bot,
  type AssistantTools,
} from '../shared.ts'
import { Badge, Toggle, useUI } from './ui.tsx'

const features = [
  ['bash', '只读 Bash', '本人可按需查询项目文件、Git 历史和未提交改动。沙箱禁止写入，联网需单独开启。'],
  ['skills', '本机 Skills', '按需读取技能说明。运行随附脚本还需开启只读 Bash。'],
  ['environment', '环境查询', '仅本人在当条消息中提供唯一环境 ID 后，助手可按需执行插件允许的只读查询。'],
  [
    'dispatch',
    '编程派发与 MR 评审',
    '本人网页点名项目并明确要求开发时自动启动，私聊保留首次授权。自动验证、修复并回传，仍按工具权限审批。',
  ],
  ['schedules', '管理定时任务', '仅本人普通私聊。关闭后不能通过助手新建或修改，已有任务继续执行。'],
] as const

function useHost(id: string) {
  const [host, setHost] = useState<AssistantHost>()
  const [failed, setFailed] = useState(false)
  const [generation, reload] = useState(0)
  useEffect(() => {
    const ctrl = new AbortController()
    setHost(undefined)
    setFailed(false)
    async function load() {
      const res = await fetch(
        '/api/assistant-capabilities' + (id ? '?bot=' + encodeURIComponent(id) : ''),
        { signal: ctrl.signal, cache: 'no-store' },
      )
      if (!res.ok) throw Error()
      const body = await res.json()
      if (!ctrl.signal.aborted) setHost(body)
    }
    void load().catch(() => {
      if (!ctrl.signal.aborted) setFailed(true)
    })
    return () => ctrl.abort()
  }, [generation, id])
  return { host, failed, reload: () => reload((n) => n + 1) }
}

export function AssistantToolPanel({
  bot,
  saved,
  change,
}: {
  bot: Bot
  saved?: Bot
  change: (next: Bot) => void
}) {
  const { data } = useUI()
  const { host, failed, reload } = useHost(bot.id)
  const current = saved ?? bot
  const enabled = bot.privateTools !== false
  const draft = bot.assistantTools ?? assistantToolDefaults
  const live = assistantTools(current)
  const platformIssue =
    data.connections?.feishu.bot !== current.id
      ? tr('未接入此助手')
      : data.platforms.feishu !== 'online'
        ? tr('飞书离线')
        : current.policy && current.policy !== 'auto'
          ? tr('未开启自动回复')
          : undefined
  const unavailable = !current.enabled
    ? tr('助手已停用')
    : !host?.ready
      ? tr('未接入 Claude Code')
      : !host.reads
        ? tr('未配置本机工具')
        : undefined
  function reason(key: keyof AssistantTools) {
    if (!saved) return tr('尚未保存')
    if (!host) return failed ? tr('检测失败') : tr('检测中')
    if (!live[key]) return tr('已关闭')
    if (unavailable) return unavailable
    if (key === 'bash') return host.sandbox ? undefined : tr('沙箱不可用')
    if (key === 'skills') return host.skills ? undefined : tr('未发现技能')
    if (key === 'environment')
      return host.environment === 'disabled'
        ? tr('未配置环境插件')
        : host.environment === 'changed'
          ? tr('授权脚本已变化')
          : host.environment === 'unavailable'
            ? tr('未安装环境技能')
            : undefined
    if (key === 'dispatch' && host.agents.length) return host.dispatch ? undefined : tr('仅本人网页可用')
    if (platformIssue) return platformIssue
    if (!host.bound) return tr('未绑定本人账号')
    if (key === 'schedules') return host.schedules ? undefined : tr('定时服务不可用')
    return !host.agents.length ? tr('未接入 Agent') : !host.dispatch ? tr('审批通道不可用') : undefined
  }
  const rule = current.defaultGroupRule
  const scope = groupSummaryWindow(rule ?? {})
  const memory = host?.memory && current.enabled && host.ready ? (current.privateMemory ?? 'auto') : 'off'
  return (
    <section>
      <div className="between">
        <h4>
          <ShieldCheck />
          {tr('私人工具')} <Badge state="gray">{tr('仅限本人')}</Badge>
        </h4>
        <button type="button" className="link" onClick={reload}>
          <RefreshCw size={13} /> {tr('重新检测')}
        </button>
      </div>
      {failed ? (
        <small role="alert">{tr('暂时无法读取执行环境，请重新检测。')}</small>
      ) : !host ? (
        <small role="status">{tr('正在检测本机工具…')}</small>
      ) : (
        <div className="tool-summary">
          <strong>Claude Code</strong>
          <span>
            {!current.enabled
              ? tr('已停用')
              : !host.ready
                ? tr('未接入')
                : current.model || tr('跟随本机默认模型')}
          </span>
          <span>
            {host.projects} {tr('个项目 ·')} {host.skills} {tr('个技能')}
          </span>
        </div>
      )}
      <div className="between">
        <strong>{tr('允许本人使用工具')}</strong>
        <Toggle
          label={tr('允许本人使用工具')}
          on={enabled}
          change={(on) => change({ ...bot, privateTools: on })}
        />
      </div>
      <small>
        {tr('状态显示已保存的权限和当前环境。开关在保存后生效。关闭总开关会停用下列工具，保留各项设置。')}
      </small>
      <div className="capability-tools">
        {features.map(([key, name, note]) => {
          const issue = reason(key)
          const changed = saved && live[key] !== (enabled && draft[key])
          return (
            <div key={key} className="capability-tool">
              <div>
                <strong>{tr(name)}</strong>
                <Badge state={!issue ? 'ok' : !live[key] || !host ? 'gray' : 'warn'}>
                  {issue || tr('可用')}
                </Badge>
                {changed && <b>{enabled && draft[key] ? tr('待开启') : tr('待关闭')}</b>}
              </div>
              <small>{tr(note)}</small>
              <fieldset disabled={!enabled || (key === 'environment' && host?.environment === 'disabled')}>
                <Toggle
                  label={tr(name)}
                  on={enabled && draft[key]}
                  change={(value) => change({ ...bot, assistantTools: { ...draft, [key]: value } })}
                />
              </fieldset>
            </div>
          )
        })}
      </div>
      {host && (
        <details className="capability-policy">
          <summary>{tr('查看实际执行环境与群聊范围')}</summary>
          <dl className="capability-facts">
            <dt>{tr('只读沙箱')}</dt>
            <dd>
              {host.sandbox ? tr('已通过隔离命令检测') : tr('未通过检测或未接入')}{' '}
              {tr('· 不继承开发会话的 Full Access')}
            </dd>
            <dt>{tr('环境技能')}</dt>
            <dd>
              {
                {
                  disabled: tr('未配置环境插件'),
                  skill: tr('由已核准的技能建立连接，仅接收只读查询结果'),
                  native: tr('使用已授权原生脚本的 SSH 校验设置'),
                  strict: tr('严格校验 SSH 主机身份'),
                  changed: tr('授权脚本已变化，已阻止执行'),
                  unavailable: tr('未检测到环境技能'),
                }[host.environment]
              }
              {tr('，未连接远端。')}
            </dd>
            <dt>{tr('编程 Agent')}</dt>
            <dd>
              {host.agents.map((a) => remoteAgents[a as keyof typeof remoteAgents] ?? a).join(tr('、')) ||
                tr('未接入')}
              {host.dispatchModel && tr(' · Codex / OpenCode 派发模型 ') + host.dispatchModel}
            </dd>
            <dt>{tr('私聊记忆')}</dt>
            <dd>
              {{ auto: tr('自动整理'), manual: tr('手动管理'), off: tr('已关闭') }[memory]}{' '}
              {tr('· 在「人格与记忆」调整，与群记忆隔离')}
            </dd>
            <dt>{tr('飞书')}</dt>
            <dd>
              {platformIssue || tr('已连接并自动回复')} ·{' '}
              {host.bound ? tr('本人已绑定') : tr('未绑定本人账号')}
            </dd>
            <dt>{tr('群聊历史')}</dt>
            <dd>
              {!current.enabled || !host.ready || platformIssue || !host.groups
                ? tr('当前不可用')
                : rule?.activity === 'mention' && rule.groupContext
                  ? tr('默认读取近期讨论，@ 总结最多 ') + scope.days + tr(' 天、') + scope.limit + tr(' 条')
                  : tr('默认不读取')}{' '}
              {tr('· 单群例外优先')}
            </dd>
            <dt>{tr('群聊技能')}</dt>
            <dd>
              {host.groupSkills
                ? host.groupSkills.granted +
                  tr(' 项授权有效，') +
                  host.groupSkills.invalid +
                  tr(' 项需重新核对')
                : tr('未接入')}{' '}
              {tr('· 按群范围提供只读资料，在「知识库与技能」调整')}
            </dd>
            <dt>{tr('图片')}</dt>
            <dd>
              {tr('每条消息最多')} {data.pictureLimit}{' '}
              {tr('张，单张最多 10 MiB。图片上限由工作台统一设置。')}
            </dd>
          </dl>
        </details>
      )}
      <small>{tr('群聊和其他成员无法使用以上私人工具。共享仓库问答、群技能和编程话题分别授权。')}</small>
    </section>
  )
}
