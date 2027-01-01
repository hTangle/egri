import { tr } from './i18n.ts'
import { useRef, useState } from 'react'
import { Trash2 } from 'lucide-react'
import {
  assistantLimits,
  assistantDefaults,
  validAssistantLimits,
  personalGroupDefaults,
  platformNames,
  replyPolicies,
  roles,
} from '../shared.ts'
import type { Bot, GroupPolicy, Platform } from '../shared.ts'
import { PersonaFields } from './AgentMemory.tsx'
import { BotModel } from './BotModel.tsx'
import { GroupRules } from './GroupRules.tsx'
import { PersonalPermissions } from './PersonalPermissions.tsx'
import { RepositoryAccess, normalizedRepositories } from './RepositoryAccess.tsx'
import { Dialog, Toggle, useUI, backendNames } from './ui.tsx'

export function BotForm({
  bot,
  platform,
  groups,
  capabilities,
}: {
  bot?: Bot
  platform?: Platform
  groups?: boolean
  capabilities?: boolean
}) {
  const { data, act, open, notify } = useUI()
  const startPersonal = !platform && data.personalAssistant
  const [b, set] = useState<Bot>(
    bot || {
      name: '',
      id: '',
      enabled: true,
      defaultGroupRule: startPersonal ? personalGroupDefaults() : undefined,
      backend: startPersonal ? 'personal' : data.model ? 'model' : data.botWorker ? 'claude' : 'faq',
      prompt: tr('请准确回答用户的问题，不确定时说明原因。'),
      skills: [],
      rules: [],
      users: [],
    },
  )
  const [tab, choose] = useState(capabilities ? 3 : groups ? 2 : 0)
  const faq = b.backend === 'faq'
  const personal = b.backend === 'personal'
  const standardCount = personal ? assistantDefaults.historyMessages : 14
  const count = b.assistantLimits?.historyMessages
  const contextPreset =
    count === undefined
      ? (b.context ?? 'standard')
      : count === 1
        ? 'current'
        : count === 5
          ? 'short'
          : count === standardCount
            ? 'standard'
            : 'custom'
  const personalRules = useRef<Pick<Bot, 'rules' | 'defaultGroupRule'>>(undefined)
  const canManageGroups = !!data.runtime && data.me.id === 'admin'
  const [revision] = useState(data.connections?.feishu.revision)
  const access = data.repositoryAccess?.rules.find((r) => r.id === bot?.id)
  const [original] = useState(access)
  const [epoch] = useState(data.repositoryAccess?.epoch)
  const [rows, setRows] = useState(original?.repositories ?? [])
  const [defaultVisible, setDefaultVisible] = useState(!!original?.defaultVisible)
  const repositories = normalizedRepositories(rows)
  const editingAccess =
    personal &&
    (defaultVisible !== !!original?.defaultVisible ||
      JSON.stringify(repositories) !== JSON.stringify(original?.repositories ?? []))
  const current = bot && data.bots.find((item) => item.id === bot.id)
  const stale =
    revision !== data.connections?.feishu.revision ||
    (editingAccess &&
      (epoch !== data.repositoryAccess?.epoch || original?.revision !== access?.revision)) ||
    (!!bot &&
      (bot.model !== current?.model ||
        bot.localTeam !== current?.localTeam ||
        JSON.stringify(bot.users) !== JSON.stringify(current?.users) ||
        bot.backend !== current?.backend ||
        bot.privateTools !== current?.privateTools ||
        JSON.stringify(bot.assistantNetwork) !== JSON.stringify(current?.assistantNetwork) ||
        JSON.stringify(bot.assistantTools) !== JSON.stringify(current?.assistantTools) ||
        JSON.stringify(bot.assistantLimits) !== JSON.stringify(current?.assistantLimits) ||
        bot.context !== current?.context ||
        bot.avatar !== current?.avatar ||
        JSON.stringify(bot.persona) !== JSON.stringify(current?.persona) ||
        bot.privateMemory !== current?.privateMemory ||
        JSON.stringify(bot.rules) !== JSON.stringify(current?.rules) ||
        JSON.stringify(bot.defaultGroupRule) !== JSON.stringify(current?.defaultGroupRule)))
  const missingKeyword = (rule?: GroupPolicy) => rule?.activity === 'keyword' && !rule.keywords?.trim()
  return (
    <Dialog wide={personal && tab === 3} title={bot ? tr('配置智能体') : tr('新建智能体')}>
      <form
        className="body stack"
        onSubmit={async (e) => {
          e.preventDefault()
          if (stale) return
          if (b.assistantLimits && !validAssistantLimits(b.assistantLimits)) {
            choose(3)
            notify(tr('请检查能力与权限中的执行限制'))
            return
          }
          if (b.localTeam && !b.model) {
            choose(0)
            notify(tr('隔离咨询需要明确选择模型'))
            return
          }
          if (!b.name.trim()) {
            choose(0)
            return
          }
          if (b.skills.some((s) => !s.content.trim() || !s.name.trim())) {
            choose(1)
            return
          }
          if (
            missingKeyword(b.defaultGroupRule) ||
            b.rules.some((r) => !r.chat.trim() || missingKeyword(r))
          ) {
            choose(2)
            return
          }
          if (editingAccess) {
            const names = repositories.map((r) => r.name.toLowerCase())
            if (
              names.some((name) => !/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,63}$/u.test(name)) ||
              new Set(names).size !== names.length
            ) {
              choose(3)
              notify(tr('请为仓库设置不重复的问答名称，可用文字、数字、点、下划线和短横线，不能以点开头。'))
              return
            }
            if (
              (defaultVisible || repositories.length) &&
              !window.confirm(
                tr('保存仓库只读权限？\n') +
                  (defaultVisible
                    ? tr(
                        '已绑定成员和已启用问答的群可查现有和以后登记的本机仓库及一级子仓库。单仓设置优先。',
                      )
                    : tr('仅开放单独授权的仓库。')) +
                  tr(
                    '跟随分支会自动共享后续提交，远端分支会按需访问 Git 服务器。相关源码片段将交给模型处理，群内答复全群可见。',
                  ),
              )
            )
              return
          }
          const result = await act('bot', {
            ...b,
            ...(editingAccess
              ? {
                  repositoryEdit: {
                    epoch,
                    revision: original?.revision ?? '',
                    defaultVisible,
                    repositories,
                  },
                }
              : {}),
            ...(bot
              ? {
                  previousUsers: bot.users,
                  previousTeam: bot.localTeam,
                  previousTools: bot.privateTools,
                  previousAssistantTools: bot.assistantTools,
                  previousNetwork: bot.assistantNetwork,
                  previousLimits: bot.assistantLimits,
                  previousContext: bot.context,
                  previousAvatar: bot.avatar,
                  previousModel: bot.model,
                  previousPersona: bot.persona,
                  previousMemory: bot.privateMemory,
                  previousRules: bot.rules,
                  previousDefaultGroupRule: bot.defaultGroupRule,
                }
              : {}),
          })
          if (result) open(platform ? { type: 'platform', platform, botId: result.id } : null)
        }}
      >
        <div className="tabs bot-tabs">
          {[
            tr('基础配置'),
            tr('技能'),
            tr('群规则'),
            personal ? tr('能力与权限') : tr('权限'),
            ...(faq ? [] : [tr('人格与记忆')]),
          ].map((n, i) => (
            <button
              key={n}
              type="button"
              disabled={personal && i === 2 && !canManageGroups}
              className={i === tab ? 'active' : ''}
              onClick={() => choose(i)}
            >
              {n}
            </button>
          ))}
        </div>
        {stale && (
          <p role="alert">
            {tr('飞书接入、仓库授权、人格、记忆、群规则或模型已更新，请关闭后重新打开，避免覆盖最新配置。')}
          </p>
        )}
        {tab === 0 && (
          <>
            <div className="between">
              {tr('启用智能体')}
              <Toggle
                label={tr('启用智能体')}
                on={b.enabled}
                change={(enabled) => set({ ...b, enabled })}
              />
            </div>
            <label>
              {tr('智能体名称')}
              <input
                required
                maxLength={40}
                value={b.name}
                onChange={(e) => set({ ...b, name: e.target.value })}
              />
            </label>
            <label>
              {tr('工作台头像')}
              <input
                maxLength={16}
                placeholder={tr('一个表情或简称，如 🦊')}
                value={b.avatar ?? ''}
                onChange={(e) => set({ ...b, avatar: e.target.value || undefined })}
              />
            </label>
            {!faq && (
              <label>
                {tr('咨询上下文')}
                <select
                  value={contextPreset}
                  onChange={(e) => {
                    const context = e.target.value as Bot['context']
                    set({
                      ...b,
                      context,
                      assistantLimits: b.assistantLimits && {
                        ...b.assistantLimits,
                        historyMessages:
                          context === 'standard'
                            ? standardCount
                            : assistantLimits({ context }).historyMessages,
                      },
                    })
                  }}
                >
                  {contextPreset === 'custom' && (
                    <option disabled value="custom">
                      {tr('自定义 · 最多')} {count} {tr('条')}
                    </option>
                  )}
                  <option value="current">{tr('仅当前问题')}</option>
                  <option value="short">{tr('精简 · 最近 5 条')}</option>
                  <option value="standard">
                    {tr('标准 · 最多')} {standardCount} {tr('条')}
                  </option>
                </select>
                <small>{tr('仅影响普通咨询。长期记忆和群历史由各自的设置控制。')}</small>
              </label>
            )}
            <label>
              {tr('平台回复状态')}
              <select
                value={b.policy || 'auto'}
                onChange={(e) => set({ ...b, policy: e.target.value as Bot['policy'] })}
              >
                {Object.entries(replyPolicies).map(([v, name]) => (
                  <option key={v} value={v}>
                    {tr(name)}
                  </option>
                ))}
              </select>
            </label>
            {b.policy && b.policy !== 'auto' && (
              <small>
                {b.policy === 'draft'
                  ? tr('平台来信仍会生成答复，仅会话所属账号在网页可见。')
                  : tr('暂停处理平台来信。工作台仍可使用。')}
              </small>
            )}
            <label>
              {tr('后端')}
              <select
                value={b.localTeam ? 'localTeam' : b.backend}
                disabled={bot?.backend === 'personal'}
                onChange={(e) => {
                  const local = e.target.value === 'localTeam'
                  const backend = (local ? 'claude' : e.target.value) as Bot['backend']
                  const next: Bot = {
                    ...b,
                    localTeam: local ? true : undefined,
                    model: undefined,
                    privateTools: undefined,
                    assistantTools: undefined,
                    assistantNetwork: undefined,
                    assistantLimits: undefined,
                    backend,
                  }
                  if (personal) {
                    personalRules.current = { defaultGroupRule: b.defaultGroupRule, rules: b.rules }
                    set({ ...next, defaultGroupRule: undefined, rules: [], skills: [] })
                  } else if (backend === 'personal') {
                    set({
                      ...next,
                      ...(personalRules.current ?? { defaultGroupRule: personalGroupDefaults() }),
                    })
                  } else set(next)
                }}
              >
                {data.personalAssistant && bot?.backend !== 'personal' && (
                  <option value="localTeam">{tr('Claude Code · 本机隔离咨询')}</option>
                )}
                {Object.entries(backendNames)
                  .filter(
                    ([v]) =>
                      v !== 'personal' ||
                      (!bot &&
                        data.personalAssistant &&
                        !b.users.length &&
                        !b.rules.length &&
                        !b.defaultGroupRule) ||
                      personal,
                  )
                  .map(([v, name]) => (
                    <option
                      key={v}
                      value={v}
                      disabled={(v === 'claude' && !data.botWorker) || (v === 'model' && !data.model)}
                    >
                      {tr(name)}
                      {(v === 'claude' && !data.botWorker) || (v === 'model' && !data.model)
                        ? tr('（未连接）')
                        : ''}
                    </option>
                  ))}
              </select>
            </label>
            {b.backend !== 'faq' && (
              <BotModel
                key={b.localTeam ? 'localTeam' : b.backend}
                backend={b.localTeam ? 'personal' : b.backend}
                value={b.model}
                change={(model) => set({ ...b, model })}
              />
            )}
            <p className="muted">
              {b.backend === 'personal'
                ? b.privateTools === false
                  ? tr(
                      '仅咨询。已关闭本人原生技能、环境查询、MR 评审与编程派发。共享仓库问答仍按独立授权运行。',
                    )
                  : tr(
                      '配置评审插件后，本人可在飞书普通私聊发送 MR 链接进行只读评审，不会在 MR 留言。飞书群问答只读，使用你的 Claude Code 额度。',
                    ) +
                    (b.defaultGroupRule?.activity === 'mention'
                      ? tr('默认响应群内 @。')
                      : tr('默认静默。')) +
                    tr('可在「群规则」调整默认行为和单群例外。')
                : b.localTeam
                  ? tr(
                      '使用所有者的模型额度，必须指定模型。每轮在临时目录运行，不加载开发文件、私有记忆或工具。',
                    )
                  : faq
                    ? tr('在已发布的文档与关键词技能中查找答案，无需模型。')
                    : b.backend === 'claude'
                      ? data.botWorker
                        ? tr('已连接独立咨询执行端。')
                        : tr('请先启动独立的 Claude Code 咨询执行端。')
                      : data.model
                        ? tr('使用服务器配置的模型服务，凭据不会发送到浏览器。')
                        : tr('请在服务器上配置 MODEL_URL、MODEL_NAME 和 MODEL_KEY。')}
            </p>
            {!faq && (
              <label>
                {tr('系统提示词')}
                <textarea
                  rows={4}
                  value={b.prompt}
                  onChange={(e) => set({ ...b, prompt: e.target.value })}
                />
              </label>
            )}
          </>
        )}
        {tab === 4 && <PersonaFields bot={b} change={set} />}
        {tab === 1 && !personal && (
          <>
            <p>
              {tr(
                '保存智能体后，在「团队资料」管理文档和技能。系统管理员可选择直接发布和回滚，或要求独立审核。',
              )}
            </p>
            {b.id && (
              <button type="button" className="btn" onClick={() => open({ type: 'team', id: b.id })}>
                {tr('打开团队资料')}
              </button>
            )}
            {b.skills.map((s, i) => (
              <details key={i}>
                <summary>
                  {tr('原有条目 ·')} {s.name}
                </summary>
                <p>{s.content}</p>
              </details>
            ))}
          </>
        )}
        {tab === 1 && personal && (
          <>
            <p>
              {tr(
                '文档和技能可直接发布、回滚。私聊和群聊独立设置。群聊可统一开放并排除个别群，也可只选指定群。',
              )}
            </p>
            {b.id ? (
              <button className="btn" type="button" onClick={() => open({ type: 'team', id: b.id })}>
                {tr('管理知识库与技能')}
              </button>
            ) : (
              <small>{tr('请先保存个人助手，再打开「知识库与技能」。')}</small>
            )}
            {!!b.skills.length && <strong>{tr('原有私聊技能 · 仅本人使用')}</strong>}
            {b.skills.map((s, i) => (
              <div className="group" key={i}>
                <div className="between">
                  <input
                    placeholder={faq ? tr('关键词') : tr('技能名称')}
                    value={s.name}
                    required
                    onChange={(e) =>
                      set({
                        ...b,
                        skills: b.skills.map((a, j) => (i === j ? { ...a, name: e.target.value } : a)),
                      })
                    }
                  />
                  <button
                    title={tr('删除技能')}
                    className="icon"
                    type="button"
                    onClick={() => set({ ...b, skills: b.skills.filter((_, j) => i !== j) })}
                  >
                    <Trash2 size={16} />
                  </button>
                </div>
                <textarea
                  required
                  rows={3}
                  placeholder={faq ? tr('答案') : tr('技能说明')}
                  value={s.content}
                  onChange={(e) =>
                    set({
                      ...b,
                      skills: b.skills.map((a, j) => (i === j ? { ...a, content: e.target.value } : a)),
                    })
                  }
                />
              </div>
            ))}
          </>
        )}
        {tab === 2 && <GroupRules bot={b} change={set} />}
        {tab === 3 && personal && (
          <PersonalPermissions bot={b} canManage={canManageGroups} change={set} showRules={() => choose(2)}>
            {canManageGroups && epoch && (
              <RepositoryAccess
                rows={rows}
                change={setRows}
                defaultVisible={defaultVisible}
                setDefaultVisible={setDefaultVisible}
              />
            )}
          </PersonalPermissions>
        )}
        {tab === 3 && !personal && (
          <>
            <p className="muted">
              {tr('仅管理员和勾选的成员可以向此智能体提问。群消息对群内所有人可见。')}
            </p>
            {data.members.map((m) => (
              <label className="check" key={m.id}>
                <input
                  type="checkbox"
                  checked={m.role === 'admin' || b.users.includes(m.id)}
                  disabled={m.role === 'admin'}
                  onChange={(e) =>
                    set({
                      ...b,
                      users: e.target.checked ? [...b.users, m.id] : b.users.filter((id) => id !== m.id),
                    })
                  }
                />
                {m.name} · {tr(roles[m.role])}
              </label>
            ))}
          </>
        )}
        {platform && (
          <small>
            {tr('保存后回到')}
            {tr(platformNames[platform])}
            {tr('机器人接入，确认消息处理和连接设置。')}
          </small>
        )}
        <button
          className="btn primary"
          disabled={stale || !!(b.assistantLimits && !validAssistantLimits(b.assistantLimits))}
        >
          {tr('保存智能体')}
        </button>
      </form>
    </Dialog>
  )
}
