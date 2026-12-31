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
  ['bash', '只读 Bash', '只读沙箱可查询工作台项目，禁止联网、写入和登录远端。'],
  ['skills', '本机 Skills', '按需读取技能说明。运行随附脚本还需开启只读 Bash。'],
  ['environment', '环境查询', '仅本人在当条消息中提供唯一环境 ID 时，可查状态和日志。'],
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
      ? '未接入此助手'
      : data.platforms.feishu !== 'online'
        ? '飞书离线'
        : current.policy && current.policy !== 'auto'
          ? '未开启自动回复'
          : undefined
  const unavailable = !current.enabled
    ? '助手已停用'
    : !host?.ready
      ? '未接入 Claude Code'
      : !host.reads
        ? '未配置本机工具'
        : undefined
  function reason(key: keyof AssistantTools) {
    if (!saved) return '尚未保存'
    if (!host) return failed ? '检测失败' : '检测中'
    if (!live[key]) return '已关闭'
    if (unavailable) return unavailable
    if (key === 'bash') return host.sandbox ? undefined : '沙箱不可用'
    if (key === 'skills') return host.skills ? undefined : '未发现技能'
    if (key === 'environment')
      return host.environment === 'disabled'
        ? '未配置环境插件'
        : host.environment === 'changed'
          ? '授权脚本已变化'
          : host.environment === 'unavailable'
            ? '未安装环境技能'
            : undefined
    if (key === 'dispatch' && host.agents.length) return host.dispatch ? undefined : '仅本人网页可用'
    if (platformIssue) return platformIssue
    if (!host.bound) return '未绑定本人账号'
    if (key === 'schedules') return host.schedules ? undefined : '定时服务不可用'
    return !host.agents.length ? '未接入 Agent' : !host.dispatch ? '审批通道不可用' : undefined
  }
  const rule = current.defaultGroupRule
  const scope = groupSummaryWindow(rule ?? {})
  const memory = host?.memory && current.enabled && host.ready ? (current.privateMemory ?? 'auto') : 'off'
  return (
    <section>
      <div className="between">
        <h4>
          <ShieldCheck />
          私人工具 <Badge state="gray">仅限本人</Badge>
        </h4>
        <button type="button" className="link" onClick={reload}>
          <RefreshCw size={13} /> 重新检测
        </button>
      </div>
      {failed ? (
        <small role="alert">暂时无法读取执行环境，请重新检测。</small>
      ) : !host ? (
        <small role="status">正在检测本机工具…</small>
      ) : (
        <div className="tool-summary">
          <strong>Claude Code</strong>
          <span>
            {!current.enabled ? '已停用' : !host.ready ? '未接入' : current.model || '跟随本机默认模型'}
          </span>
          <span>
            {host.projects} 个项目 · {host.skills} 个技能
          </span>
        </div>
      )}
      <div className="between">
        <strong>允许本人使用工具</strong>
        <Toggle
          label="允许本人使用工具"
          on={enabled}
          change={(on) => change({ ...bot, privateTools: on })}
        />
      </div>
      <small>
        状态显示已保存的权限和当前环境。开关在保存后生效。关闭总开关会停用下列工具，保留各项设置。
      </small>
      <div className="capability-tools">
        {features.map(([key, name, note]) => {
          const issue = reason(key)
          const changed = saved && live[key] !== (enabled && draft[key])
          return (
            <div key={key} className="capability-tool">
              <div>
                <strong>{name}</strong>
                <Badge state={!issue ? 'ok' : !live[key] || !host ? 'gray' : 'warn'}>
                  {issue || '可用'}
                </Badge>
                {changed && <b>{enabled && draft[key] ? '待开启' : '待关闭'}</b>}
              </div>
              <small>{note}</small>
              <fieldset disabled={!enabled || (key === 'environment' && host?.environment === 'disabled')}>
                <Toggle
                  label={name}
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
          <summary>查看实际执行环境与群聊范围</summary>
          <dl className="capability-facts">
            <dt>只读沙箱</dt>
            <dd>
              {host.sandbox ? '已通过隔离命令检测' : '未通过检测或未接入'} · 不继承开发会话的 Full Access
            </dd>
            <dt>环境技能</dt>
            <dd>
              {
                {
                  disabled: '未配置环境插件',
                  native: '使用已授权原生脚本的 SSH 校验设置',
                  strict: '严格校验 SSH 主机身份',
                  changed: '授权脚本已变化，已阻止执行',
                  unavailable: '未检测到环境技能',
                }[host.environment]
              }
              ，未连接远端。
            </dd>
            <dt>编程 Agent</dt>
            <dd>
              {host.agents.map((a) => remoteAgents[a as keyof typeof remoteAgents] ?? a).join('、') ||
                '未接入'}
              {host.dispatchModel && ' · Codex / OpenCode 派发模型 ' + host.dispatchModel}
            </dd>
            <dt>私聊记忆</dt>
            <dd>
              {{ auto: '自动整理', manual: '手动管理', off: '已关闭' }[memory]} ·
              在「人格与记忆」调整，与群记忆隔离
            </dd>
            <dt>飞书</dt>
            <dd>
              {platformIssue || '已连接并自动回复'} · {host.bound ? '本人已绑定' : '未绑定本人账号'}
            </dd>
            <dt>群聊历史</dt>
            <dd>
              {!current.enabled || !host.ready || platformIssue || !host.groups
                ? '当前不可用'
                : rule?.activity === 'mention' && rule.groupContext
                  ? '默认读取近期讨论，@ 总结最多 ' + scope.days + ' 天、' + scope.limit + ' 条'
                  : '默认不读取'}{' '}
              · 单群例外优先
            </dd>
            <dt>群聊技能</dt>
            <dd>
              {host.groupSkills
                ? host.groupSkills.granted + ' 项授权有效，' + host.groupSkills.invalid + ' 项需重新核对'
                : '未接入'}{' '}
              · 按群范围提供只读资料，在「知识库与技能」调整
            </dd>
            <dt>图片</dt>
            <dd>每条消息最多 {data.pictureLimit} 张，单张最多 10 MiB。图片上限由工作台统一设置。</dd>
          </dl>
        </details>
      )}
      <small>群聊和其他成员无法使用以上私人工具。共享仓库问答、群技能和编程话题分别授权。</small>
    </section>
  )
}
