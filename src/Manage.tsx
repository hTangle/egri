import { sessionTitle, machineName } from './sessions.ts'
import { tr } from './i18n.ts'
import { lazyPanel } from './PanelBoundary.tsx'
import { PageState } from './PageState.tsx'
import { SettingsCenter } from './SettingsCenter.tsx'
import { Suspense, useState } from 'react'
import { WorkLinks } from './WorkLinks.tsx'
import { Devices } from './devices/Devices.tsx'
import { PeerStart } from './devices/PeerThread.tsx'
import { CallsPanel, Panel, RecoveryPanel } from './Operations.tsx'
import { PictureSettings } from './PictureSettings.tsx'
import { errorMessage } from './remote.ts'
import { NewRemote } from './RemoteTools.tsx'
import { BotModel } from './BotModel.tsx'
import { rememberLaunch, workerPreferences } from './launch-preferences.ts'
import {
  Bot as BotIcon,
  ChevronRight,
  Folder,
  LogOut,
  MessageSquare,
  Plus,
  Server,
  ArrowUpRight,
  Settings2,
  Search,
  Smartphone,
} from 'lucide-react'
import {
  brand,
  agents,
  development,
  canSelectBotModel,
  participationModes,
  platformNames,
  platforms,
  replyPolicies,
  replyNames,
  roles,
  modelPattern,
} from '../shared.ts'
import { SettingFields, SettingsDialog } from './SessionSettings.tsx'
import type { Agent, BotModelChoice, Member, Platform } from '../shared.ts'
import {
  accountName,
  Badge,
  Brand,
  Dialog,
  Logo,
  Paste,
  Toggle,
  backendNames,
  platformStatus,
  useUI,
} from './ui.tsx'
import type { Modal, Page, NewSessionOptions } from './ui.tsx'
import { DiffDialog } from './Chat.tsx'
import { BotActionDialog } from './BotActions.tsx'
import { PlatformRecords, GroupReviews, GroupMemories } from './PlatformRecords.tsx'
import PlatformSetup from './PlatformSetup.tsx'
import { MemoryDialog } from './AgentMemory.tsx'
import { Grants, AccessHistory } from './Grants.tsx'
const Team = lazyPanel(() => import('./Team.tsx'), 'Team')
const BotForm = lazyPanel(
  async () => ({ default: (await import('./BotForm.tsx')).BotForm }),
  'BotForm',
  'BotForm',
)
const ToDevelopment = lazyPanel(() => import('./ToDevelopment.tsx'), 'ToDevelopment')
const SourceDialog = lazyPanel(() => import('./SourceDialog.tsx'), 'SourceDialog')
const Schedules = lazyPanel(() => import('./Schedules.tsx'), 'Schedules')

export function Manage({ page }: { page: Exclude<Page, 'chat' | 'usage' | 'tasks'> }) {
  const { data, open, act, select } = useUI()
  const admin = data.me.role === 'admin'
  const [query, search] = useState('')
  const matches = (value: string) => value.toLowerCase().includes(query.trim().toLowerCase())
  const members =
    page === 'members' && admin
      ? data.members.filter((m) => matches([accountName(m), m.id, tr(roles[m.role])].join(' ')))
      : []
  const bots =
    page === 'bots'
      ? data.bots.filter((b) => matches([b.name, b.id, b.model, backendNames[b.backend]].join(' ')))
      : []
  const filtering =
    query ||
    (page === 'members' && admin && data.members.length > 4) ||
    (page === 'bots' && data.bots.length > 4)
  const [title, desc] = {
    bots: [
      tr('智能体'),
      tr('管理智能体的模型、知识库和回复方式。工作台试用会新开独立会话，内容不会发到飞书。'),
    ],
    members: [
      tr('成员权限'),
      tr(
        '开发者可在网页操作获授权的项目。只有绑定飞书的工作台管理员可从飞书发起开发操作。本机开发会话仅限所有者。',
      ),
    ],
    channels: [
      tr('平台接入'),
      data.connections
        ? tr(
            '接入已有的飞书机器人。同事在飞书里发消息，工作台调用指定的 Agent 处理，再通过机器人回复到原会话。',
          )
        : tr('将飞书账号关联到工作台，在网页和私聊之间接续会话。'),
    ],
  }[page]
  return (
    <main className={'management ' + page}>
      <div className="scroll">
        <div className="settings">
          <div className="heading">
            <h2>{title}</h2>
            {page !== 'channels' && admin && (
              <button
                className="btn primary"
                onClick={() => open({ type: page === 'bots' ? 'bot' : 'member' })}
              >
                <Plus />
                {page === 'bots' ? tr('新建智能体') : tr('添加成员')}
              </button>
            )}
          </div>
          <p className="muted">{desc}</p>
          {filtering && (
            <div className="management-filter">
              <label>
                <Search size={16} />
                <input
                  type="search"
                  aria-label={page === 'bots' ? tr('搜索智能体') : tr('搜索成员')}
                  placeholder={page === 'bots' ? tr('搜索智能体、后端或模型') : tr('搜索成员、账号或角色')}
                  value={query}
                  onChange={(event) => search(event.target.value)}
                />
              </label>
              <small aria-live="polite">
                {page === 'bots' ? bots.length + tr(' 个智能体') : members.length + tr(' 位成员')}
              </small>
              {query && (
                <button className="link" onClick={() => search('')}>
                  {tr('清除')}
                </button>
              )}
            </div>
          )}
          {query &&
            ((page === 'bots' && !bots.length && data.bots.length > 0) ||
              (page === 'members' && !members.length)) && (
              <PageState
                kind="empty"
                title={page === 'bots' ? tr('未找到智能体') : tr('未找到成员')}
                action={() => search('')}
                label={tr('清除搜索')}
              />
            )}
          {data.runtime && page === 'channels' && data.connections && (
            <Panel title={tr('飞书补收与投递')}>
              <RecoveryPanel />
            </Panel>
          )}
          {page === 'channels' && (
            <>
              {data.runtime && !!data.groupPending && <GroupReviews />}
              {platforms.map((p) => {
                const config = data.connections?.[p]
                const bot = data.bots.find((b) => b.id === config?.bot)
                const configured = config && config.origin !== 'empty'
                const status = data.platforms[p]
                return (
                  <div className="row platform-row" key={p}>
                    <Brand p={p} size={32} />
                    <div className="grow">
                      <strong>
                        {tr(platformNames[p])}
                        {tr('机器人')}
                      </strong>
                      <p>
                        {config
                          ? bot
                            ? bot.name +
                              ' · ' +
                              (bot.enabled ? tr(replyPolicies[bot.policy || 'auto']) : tr('已停用'))
                            : configured
                              ? tr('待选择处理方式')
                              : tr('尚未接入飞书机器人')
                          : data.me.ids[p] || tr('尚未绑定账号')}
                      </p>
                      {configured && bot && bot.backend !== 'faq' && admin && (
                        <button
                          className="link bot-default-model"
                          onClick={() => open({ type: 'bot', bot })}
                        >
                          {tr('默认模型 ·')}{' '}
                          {bot.model ||
                            (bot.backend === 'model'
                              ? data.model || tr('跟随服务器')
                              : tr('跟随 Claude Code'))}
                          <ChevronRight size={13} />
                        </button>
                      )}
                      {configured && bot?.backend === 'personal' && data.me.id === 'admin' && (
                        <p>
                          <button className="link" onClick={() => open({ type: 'bot', bot, groups: true })}>
                            {tr('群问答设置')}
                          </button>{' '}
                          ·{' '}
                          {bot.defaultGroupRule?.activity === 'mention'
                            ? tr('默认响应 @') +
                              tr(' · 回复模式 ') +
                              tr(replyNames[bot.defaultGroupRule.reply]) +
                              (bot.defaultGroupRule.participation &&
                              bot.defaultGroupRule.participation !== 'off'
                                ? tr(' · 主动参与程度') +
                                  tr(participationModes[bot.defaultGroupRule.participation])
                                : '') +
                              (bot.defaultGroupRule.memory ? tr(' · 群记忆已开启') : '') +
                              (bot.rules.length ? ' · ' + bot.rules.length + tr(' 个例外') : '')
                            : tr('已启用 ') +
                              bot.rules.filter((r) => r.activity === 'mention').length +
                              tr(' 个群')}
                        </p>
                      )}
                      {config?.reactionFailed && (
                        <p role="status">
                          {tr('表情更新失败，请在「管理」中查看所需权限，并核对网络连接。')}
                        </p>
                      )}
                      {config && configured && (
                        <p>
                          {data.me.ids[p] ? (
                            tr('我的账号已绑定')
                          ) : (
                            <>
                              {bot?.backend === 'personal' && tr('私聊仅限本人，首次使用需绑定。')}
                              <button
                                className="link"
                                onClick={() => open({ type: 'bindSelf', platform: p })}
                              >
                                {tr('绑定我的')}
                                {tr(platformNames[p])}
                                {tr('账号')}
                              </button>
                            </>
                          )}
                        </p>
                      )}
                    </div>
                    <Badge state={status === 'online' ? 'ok' : status === 'error' ? 'warn' : 'gray'}>
                      {status === 'offline' && configured ? tr('已断开') : platformStatus[status]}
                    </Badge>
                    <button
                      className="btn"
                      aria-label={
                        config ? (configured ? tr('管理') : tr('接入')) + tr(platformNames[p]) : undefined
                      }
                      onClick={() => open({ type: 'platform', platform: p })}
                    >
                      {config ? (configured ? tr('管理') : tr('接入')) : tr('查看')}
                      <ChevronRight />
                    </button>
                  </div>
                )
              })}
              {data.connections && (
                <p className="muted">
                  {data.runtime && tr('开发会话可在「同步会话」中开启飞书本人话题同步，无需逐个发送指令。')}
                  {tr('连接后，在飞书私聊机器人发送')} <code>!id</code>
                  {tr(
                    '，用返回的账号 ID 绑定本人。团队私聊需在「成员权限」中授权。已开启群问答的飞书群可直接 @ 机器人。飞书机器人会在原消息下用「冲！」表示正在处理，答复发送成功后换成「完成」。',
                  )}
                </p>
              )}
              {admin && !data.demo && (!data.runtime || data.me.id === 'admin') && (
                <PictureSettings key={data.pictureLimit} />
              )}
              {data.runtime &&
                data.me.id === 'admin' &&
                data.bots.some(
                  (b) => b.id === data.connections?.feishu.bot && b.backend === 'personal',
                ) && <GroupMemories key={data.connections?.feishu.bot} />}
              <PlatformRecords />
              <h3>{tr('私聊指令')}</h3>
              {!admin && (data.bridge || data.worker) && (
                <p className="muted">
                  {tr('飞书只读同步你的开发会话。发送任务和切换参数请使用网页工作台。')}
                </p>
              )}
              {[
                ['!id', tr('获取账号 ID，交给管理员绑定')],
                ...(data.runtime
                  ? [[tr('代码问答'), tr('直接问「登录接口怎么实现？」或「我能查哪些仓库？」')]]
                  : []),
                ['!list', tr('列出可用的会话和项目')],
                [
                  tr('!use 会话ID'),
                  data.runtime
                    ? tr('普通私聊切换咨询会话，飞书开发接力请在网页开启话题')
                    : tr('将当前私聊切换到指定会话'),
                ],
                [
                  '!status',
                  data.runtime ? tr('查看咨询进度、本机任务与待处理审批') : tr('查看咨询处理进度'),
                ],
                ...(data.bridge
                  ? [
                      ['!bridge', tr('列出远程会话')],
                      [
                        '!bridge machines',
                        admin ? tr('查看设备、Agent 与新建会话指令') : tr('查看设备与 Agent'),
                      ],
                      [tr('!bridge 会话ID'), tr('同步当前私聊和远端会话')],
                    ]
                  : []),
                ...(data.bridge && admin
                  ? [
                      [tr('!steer 新指令'), tr('向运行中的远端会话插入指令')],
                      ['!resume · !switch', tr('恢复远端会话或接管本地会话')],
                    ]
                  : []),
                ...(data.runtime
                  ? [
                      [tr('!queue · !cancel 消息ID'), tr('查看队列或移除来自本私聊的消息')],
                      ['!pause · !continue', tr('暂停队列或继续本私聊的排队任务')],
                      [tr('!approve 请求ID'), tr('仅允许一次已核对的操作')],
                      [tr('!reject 请求ID'), tr('拒绝待处理的请求')],
                    ]
                  : data.worker && admin
                    ? [
                        [tr('!dev codex 项目名'), tr('创建开发会话，也支持 claude')],
                        ['!settings', tr('查看当前开发会话设置，追加 reset 可恢复默认')],
                        ['!models', tr('查看模型与支持的思考强度')],
                        [tr('!model 模型ID [强度]'), tr('切换当前会话的模型，可同时指定思考强度')],
                        ['!effort high', tr('更改思考强度，使用 default 跟随 CLI')],
                        ['!mode review', tr('切换到只读或计划模式，用 edit 恢复编辑')],
                      ]
                    : []),
                ...(!data.connections ? [[tr('!bot 智能体ID'), tr('切换处理智能体')]] : []),
                ['!history', tr('查看最近 8 条消息')],
                ['!stop', admin ? tr('停止当前任务') : tr('停止当前咨询')],
                ['!leave', tr('退出开发接力，之后的新消息由平台指定的 Agent 处理')],
              ].map(([cmd, msg]) => (
                <div className="command" key={cmd}>
                  <code>{cmd}</code>
                  <span>{msg}</span>
                </div>
              ))}
            </>
          )}
          {page === 'members' &&
            admin &&
            members.map((m) => (
              <div className="row" key={m.id}>
                <div className="avatar">{accountName(m)[0]}</div>
                <div className="grow">
                  <strong>{accountName(m)}</strong>
                  <small> · {m.id}</small>
                  <p>
                    {tr(roles[m.role])} ·{' '}
                    {platforms
                      .filter((p) => m.ids[p])
                      .map((p) => tr(platformNames[p]))
                      .join(tr('、')) || tr('未关联平台')}
                  </p>
                </div>
                <Badge state={m.enabled ? 'ok' : 'gray'}>{m.enabled ? tr('已启用') : tr('已停用')}</Badge>
                <button className="btn" onClick={() => open({ type: 'member', member: m })}>
                  {tr('编辑')}
                </button>
              </div>
            ))}
          {page === 'bots' && !!data.managedBots?.length && (
            <section>
              <h3>{tr('受托管理')}</h3>
              {data.managedBots.map((b) => (
                <div className="row" key={b.id}>
                  <div className="grow">
                    <strong>{b.name}</strong>
                    <p>{tr('管理权限与咨询权限分别分配')}</p>
                  </div>
                  <button className="btn" onClick={() => open({ type: 'team', id: b.id })}>
                    {tr('团队资料')}
                  </button>
                </div>
              ))}
            </section>
          )}
          {page === 'bots' &&
            (data.bots.length ? (
              bots.map((b) => (
                <div className="row bot-row" key={b.id}>
                  <div className="avatar">
                    <BotIcon size={21} />
                  </div>
                  <div className="grow">
                    <div className="bot-summary">
                      <strong>{b.name}</strong>
                      <Badge state={b.enabled ? 'ok' : 'gray'}>
                        {b.enabled ? tr(replyPolicies[b.policy || 'auto']) : tr('已停用')}
                      </Badge>
                    </div>
                    <p>
                      {backendNames[b.backend]} <small>· {b.id}</small>
                    </p>
                  </div>
                  <div className="bot-links">
                    {admin && data.me.id === 'admin' && data.runtime && b.backend === 'personal' && (
                      <button
                        className="link"
                        aria-label={b.name + tr(' · 能力与权限')}
                        onClick={() => open({ type: 'bot', bot: b, capabilities: true })}
                      >
                        {tr('能力与权限')} <ChevronRight size={13} />
                      </button>
                    )}
                    {admin && (b.backend !== 'personal' || data.me.id === 'admin') && (
                      <button
                        className="link bot-default-model"
                        onClick={() => open({ type: 'team', id: b.id })}
                      >
                        {b.backend === 'personal' ? tr('知识库与技能') : tr('团队资料')}
                        <ChevronRight size={13} />
                      </button>
                    )}
                    {admin && b.backend !== 'faq' && (
                      <button
                        type="button"
                        className="link bot-default-model"
                        onClick={() => open({ type: 'bot', bot: b })}
                      >
                        {tr('默认模型 ·')}{' '}
                        {b.model ||
                          (b.backend === 'model' ? data.model || tr('跟随服务器') : tr('跟随 Claude Code'))}
                        <ChevronRight size={13} />
                      </button>
                    )}
                    {b.backend !== 'faq' && b.enabled && (
                      <button
                        className="link bot-platforms"
                        onClick={() => open({ type: 'memories', bot: b })}
                      >
                        {tr('我的记忆')}
                        <ChevronRight size={13} />
                      </button>
                    )}
                    {data.connections && (
                      <button
                        className="link bot-platforms"
                        onClick={() => open({ type: 'platform', platform: 'feishu', botId: b.id })}
                      >
                        {data.connections.feishu.bot === b.id ? tr('飞书') : tr('接入飞书机器人')}
                        <ChevronRight size={13} />
                      </button>
                    )}
                  </div>
                  {admin && (
                    <button className="btn" onClick={() => open({ type: 'bot', bot: b })}>
                      <Settings2 />
                      {tr('配置')}
                    </button>
                  )}
                  <button
                    className="btn"
                    disabled={!b.enabled}
                    onClick={async () => {
                      const res = await act('create', { bot: b.id })
                      if (res?.id) select(res.id)
                    }}
                  >
                    <MessageSquare />
                    {tr('工作台试用')}
                  </button>
                </div>
              ))
            ) : data.managedBots?.length ? null : (
              <div className="empty">
                <Logo size={32} />
                <p>
                  {admin
                    ? tr('新建智能体，为它添加知识、技能和群规则。')
                    : tr('暂无可用智能体，请联系管理员授权。')}
                </p>
              </div>
            ))}
          {data.runtime && page === 'bots' && (
            <Panel title={tr('任务交接')}>
              <WorkLinks />
            </Panel>
          )}
          {data.runtime && page === 'bots' && (
            <Panel title={tr('调用记录与预算')}>
              <CallsPanel />
            </Panel>
          )}
          {page === 'members' && admin && (
            <Panel title={tr('授权记录')}>
              <AccessHistory />
            </Panel>
          )}
        </div>
      </div>
    </main>
  )
}
function NewDialog({
  device,
  bot: preferBot,
  directory,
  agent: preferredAgent,
  history,
}: NewSessionOptions) {
  const { data, act, select, open, go, remote } = useUI()
  const [chosen, choose] = useState(device)
  const [locked, lock] = useState(false)
  const machines = remote.index?.machines ?? []
  const target =
    chosen ??
    ((data.runtime || data.bridge) && !remote.index && !remote.error
      ? 'loading'
      : (machines[0]?.id ?? 'worker'))
  const machine = machines.find((m) => m.id === target)
  const [worker] = useState(() => workerPreferences(data))
  const [project, setProject] = useState(
    device === 'worker' && directory ? directory : (worker.project ?? data.projects[0]?.name),
  )
  const [agent, setAgent] = useState<Agent>(
    worker.agent(project) ?? data.agents.find((a) => a === preferredAgent) ?? data.agents[0],
  )
  const [settings, setSettings] = useState(() => worker.settings(agent, project))
  const [mode, setMode] = useState(
    preferBot ||
      !development(data.me) ||
      (!data.runtime && !data.bridge && !data.worker && data.bots.length)
      ? 'bot'
      : 'dev',
  )
  const [bot, setBot] = useState(data.bots.find((b) => b.enabled)?.id)
  const [botModel, setBotModel] = useState<BotModelChoice>()
  const assistant = data.bots.find((b) => b.id === bot && b.enabled)
  const backend = assistant?.backend
  const dev = mode === 'dev'
  const peers =
    remote.index?.peers?.devices.filter((p) =>
      p.projects.some((v) => p.allowed.includes(v.id) && v.access === 'execute'),
    ) ?? []
  if (dev && target.startsWith('peer:'))
    return (
      <PeerStart
        peer={peers.find((p) => 'peer:' + p.id === target)}
        directory={directory}
        back={() => choose('local')}
      />
    )
  const controls = (
    <>
      {development(data.me) && (
        <div className="tabs">
          {['dev', 'bot'].map((t) => (
            <button
              type="button"
              key={t}
              disabled={locked}
              className={mode === t ? 'active' : ''}
              onClick={() => setMode(t)}
            >
              {t === 'dev' ? tr('开发会话') : tr('智能体会话')}
            </button>
          ))}
        </div>
      )}
      {dev && (data.bridge || peers.length > 0) && (
        <label>
          {tr('运行设备')}
          <select
            aria-label={tr('运行设备')}
            value={target}
            disabled={locked}
            onChange={(e) => choose(e.target.value)}
          >
            {machines.map((m) => (
              <option key={m.id} value={m.id}>
                {machineName(m)} · {m.os}
              </option>
            ))}
            {peers.map((p) => (
              <option key={p.id} value={'peer:' + p.id} disabled={!p.online}>
                {p.name} · {p.online ? tr('在线') : tr('离线')}
              </option>
            ))}
            {!machine && target !== 'worker' && (
              <option value={target}>{target === 'loading' ? tr('正在加载…') : tr('设备离线')}</option>
            )}
            <option value="worker">
              {data.worker || tr('离线')} {tr('· 轻量执行端')}
            </option>
          </select>
        </label>
      )}
      {dev && data.bridge && !machines.length && (
        <small>
          {remote.error || (!remote.index ? tr('正在加载远程设备…') : tr('暂无在线远程设备'))}{' '}
          <button type="button" className="link" onClick={() => open({ type: 'workers' })}>
            {tr('管理设备')}
          </button>
        </small>
      )}
    </>
  )
  if (dev && machine)
    return (
      <Dialog className="new-session-dialog" title={tr('新建会话')}>
        <NewRemote
          key={machine.id}
          machine={machine}
          lock={lock}
          initial={device === machine.id ? { directory, agent: preferredAgent, history } : undefined}
        >
          {controls}
        </NewRemote>
      </Dialog>
    )
  return (
    <Dialog className="new-session-dialog" title={tr('新建会话')}>
      <div className="body stack">
        {controls}
        {dev && data.runtime && !machine ? (
          remote.error ? (
            <button className="btn" onClick={remote.refresh}>
              {tr('本机连接失败，点击重试')}
            </button>
          ) : (
            <small>{tr('正在加载本机项目…')}</small>
          )
        ) : (
          <form
            className="stack"
            onSubmit={async (e) => {
              e.preventDefault()
              const res = await act('create', dev ? { agent, project, settings } : { bot, botModel })
              if (res?.id) {
                if (dev) rememberLaunch(data, 'worker', res.id)
                select(res.id)
              }
            }}
          >
            {dev ? (
              <>
                {data.worker && target === 'worker' ? (
                  <>
                    <label>{tr('选择 Agent')}</label>
                    <div className="choices">
                      {data.agents.map((a) => (
                        <button
                          type="button"
                          aria-label={agents[a]}
                          key={a}
                          onClick={() => {
                            if (agent !== a) {
                              setAgent(a)
                              setSettings({
                                ...worker.settings(a, project),
                                instructions: settings.instructions,
                              })
                            }
                          }}
                          className={agent === a ? 'chosen' : ''}
                        >
                          <Logo agent={a} />
                          {agents[a]}
                        </button>
                      ))}
                    </div>
                    <label>
                      {tr('项目目录')}
                      <select
                        value={project}
                        onChange={(e) => {
                          const project = e.target.value
                          const next = worker.agent(project) ?? agent
                          setProject(project)
                          setAgent(next)
                          setSettings({
                            ...worker.settings(next, project),
                            instructions: settings.instructions,
                          })
                        }}
                      >
                        {data.projects.map((p) => (
                          <option key={p.name} value={p.name}>
                            {p.name} · {p.branch}
                          </option>
                        ))}
                      </select>
                    </label>
                    {agent && (
                      <SettingFields key={agent} agent={agent} value={settings} change={setSettings} />
                    )}
                    <p className="muted">
                      <Folder size={15} /> {data.worker} ·{' '}
                      {data.demo ? tr('仅模拟运行，不写入真实文件') : tr('实际可用模型取决于执行端账号')}
                    </p>
                  </>
                ) : (
                  <button className="btn" type="button" onClick={() => open({ type: 'workers' })}>
                    {tr('查看执行端配置')}
                  </button>
                )}
              </>
            ) : bot ? (
              <>
                <label>
                  {tr('选择智能体')}
                  <select
                    value={bot}
                    onChange={(e) => {
                      setBot(e.target.value)
                      setBotModel(undefined)
                    }}
                  >
                    {data.bots
                      .filter((b) => b.enabled)
                      .map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.name}
                        </option>
                      ))}
                  </select>
                </label>
                {assistant &&
                  !assistant.localTeam &&
                  backend &&
                  !data.demo &&
                  canSelectBotModel(data.me, backend) && (
                    <BotModel
                      key={assistant.id + backend}
                      backend={backend}
                      sessionBot={assistant}
                      value={botModel?.backend === backend ? botModel.id : undefined}
                      change={(id) => setBotModel(id ? { backend, id } : undefined)}
                    />
                  )}
                {backend === 'faq' && <small>{tr('本地知识问答使用固定答复，不调用模型。')}</small>}
                <p className="muted">
                  {tr('可附加文本、整理答复、跟踪任务。个人助手还可分析你明确选定的 Git 文件。')}
                </p>
              </>
            ) : data.me.role === 'admin' ? (
              <button className="btn" type="button" onClick={() => open({ type: 'bot' })}>
                <Plus /> {tr('新建智能体')}
              </button>
            ) : (
              <button className="btn" type="button" onClick={() => go('bots')}>
                {tr('查看可用智能体')}
              </button>
            )}
            <button
              className="btn primary session-footer"
              disabled={
                dev
                  ? target !== 'worker' ||
                    !data.worker ||
                    !agent ||
                    !project ||
                    (!!settings.model && !modelPattern.test(settings.model))
                  : !assistant
              }
            >
              {tr('创建会话')}
            </button>
          </form>
        )}
      </div>
    </Dialog>
  )
}
function MemberForm({ member }: { member?: Member }) {
  const { act, open } = useUI()
  const [m, set] = useState<Member>(member || { name: '', role: 'member', id: '', ids: {}, enabled: true })
  const [rotate, reset] = useState(false)
  const [token, show] = useState('')
  if (token)
    return (
      <Dialog title={tr('成员访问密钥')}>
        <div className="body stack">
          <p>
            {tr('仅显示一次，请通过安全渠道交给')} {m.name}
            {tr('。')}
          </p>
          <Paste value={token} />
          <button className="btn primary" onClick={() => open(null)}>
            {tr('已保存')}
          </button>
        </div>
      </Dialog>
    )
  return (
    <Dialog title={member ? tr('编辑成员') : tr('添加成员')}>
      <form
        className="body stack"
        onSubmit={async (e) => {
          e.preventDefault()
          const result = await act('member', { member: m, rotate })
          if (result?.token) show(result.token)
          else if (result) open(null)
        }}
      >
        <label>
          {tr('名称')}
          <input
            value={m.name}
            required
            maxLength={40}
            onChange={(e) => set({ ...m, name: e.target.value })}
          />
        </label>
        <label>
          {tr('角色')}
          <select
            disabled={m.id === 'admin'}
            value={m.role}
            onChange={(e) =>
              set({
                ...m,
                role: e.target.value as Member['role'],
                botGrants: undefined,
                projectGrants: undefined,
                remoteRights: undefined,
              })
            }
          >
            {Object.entries(roles).map(([id, name]) => (
              <option key={id} value={id}>
                {tr(name)}
              </option>
            ))}
          </select>
        </label>
        <Grants value={m} change={set} />
        <p className="muted">
          {tr(
            '用户在平台私聊发送 !id 后，将返回的账号 ID 填入下方。请核实身份，绑定后可直接使用该成员权限。',
          )}
        </p>
        {platforms.map((p) => (
          <label key={p}>
            {tr(platformNames[p])} {tr('账号 ID')}
            <input
              value={m.ids[p] ?? ''}
              placeholder={tr('未绑定')}
              onChange={(e) => set({ ...m, ids: { ...m.ids, [p]: e.target.value } })}
            />
          </label>
        ))}
        {m.id !== 'admin' && (
          <div className="between">
            {tr('启用账号')}
            <Toggle label={tr('启用账号')} on={m.enabled} change={(enabled) => set({ ...m, enabled })} />
          </div>
        )}
        {member && m.id !== 'admin' && (
          <label className="check">
            <input type="checkbox" checked={rotate} onChange={(e) => reset(e.target.checked)} />
            {tr('重置访问密钥并退出已有登录')}
          </label>
        )}
        <button className="btn primary">{tr('保存成员')}</button>
      </form>
    </Dialog>
  )
}
function PlatformDialog({ p }: { p: Platform }) {
  const { data, act } = useUI()
  const [msg, input] = useState('!list')
  const [group, setGroup] = useState('')
  const [reply, show] = useState('')
  return (
    <Dialog title={tr(platformNames[p]) + tr('接入')}>
      <div className="body stack">
        <div className="between">
          <Brand p={p} size={34} />
          {platformStatus[data.platforms[p]]}
          {data.demo ? tr(' · 演示模式') : ''}
        </div>
        <p>
          {tr('在平台中私聊发送 !id，联系管理员绑定账号。用 !list 查看会话，!use 会话ID 开始同步。')}
          {data.bridge && tr('远程会话用 !bridge 查看，!bridge 会话ID 关联。')}
        </p>
        {data.demo && (
          <form
            className="group"
            onSubmit={async (e) => {
              e.preventDefault()
              const res = await act('simulate', { platform: p, text: msg, group })
              show(res?.response || '')
            }}
          >
            <strong>{tr('模拟平台来信')}</strong>
            <input
              value={group}
              placeholder={tr('群 ID，留空表示私聊')}
              onChange={(e) => setGroup(e.target.value)}
            />
            <input
              value={msg}
              required
              placeholder={tr('消息或指令')}
              onChange={(e) => input(e.target.value)}
            />
            <button className="btn">{tr('模拟发送')}</button>
            {reply && <div className="sim-reply">{reply}</div>}
          </form>
        )}
      </div>
    </Dialog>
  )
}

function Rename({ id, title, remote: runtime }: { id: string; title: string; remote: boolean }) {
  const { act, open, notify, remote } = useUI()
  const [saving, setSaving] = useState(false)
  return (
    <Dialog title={tr('重命名会话')}>
      <form
        className="body stack"
        onSubmit={async (e) => {
          e.preventDefault()
          const title = String(new FormData(e.currentTarget).get('title')).trim()
          if (!title || saving) return
          setSaving(true)
          try {
            if (runtime) {
              await remote.api.request('rename', { id, title })
              remote.refresh()
            } else if (!(await act('update', { id, title }))) return
            open(null)
          } catch (err) {
            notify(errorMessage(err))
          } finally {
            setSaving(false)
          }
        }}
      >
        <input
          autoFocus
          aria-label={tr('会话名称')}
          name="title"
          defaultValue={title}
          onFocus={(e) => e.currentTarget.select()}
          maxLength={80}
          required
        />
        {runtime && <small>{tr('只更改工作台中的名称，保留原生 CLI 历史。')}</small>}
        <button className="btn primary" disabled={saving}>
          {tr('保存')}
        </button>
      </form>
    </Dialog>
  )
}
export function Modals({ modal }: { modal: Modal }) {
  const { data, act, open, install, remote } = useUI()
  const s = data.sessions.find((s) => s.id === data.selected)
  if (modal.type === 'new') return <NewDialog {...modal} />
  if (modal.type === 'schedules' && data.runtime && data.me.id === 'admin')
    return (
      <Suspense
        fallback={
          <Dialog title={tr('定时任务')}>
            <div className="body">
              <PageState title={tr('正在读取设置…')} />
            </div>
          </Dialog>
        }
      >
        <Schedules {...modal} />
      </Suspense>
    )
  if (modal.type === 'sources' || modal.type === 'analyze')
    return modal.type === 'analyze' || s?.id === modal.id ? (
      <Suspense
        fallback={
          <Dialog title={tr('正在打开项目资料…')}>
            <div />
          </Dialog>
        }
      >
        {modal.type === 'analyze' ? (
          <SourceDialog file={modal} />
        ) : (
          <SourceDialog key={s!.id} session={s!} />
        )}
      </Suspense>
    ) : null
  if (modal.type === 'groupReview')
    return data.runtime && data.me.id === 'admin' ? (
      <Suspense fallback={null}>
        <ToDevelopment review={modal.request} text={modal.request.question} from="group" />
      </Suspense>
    ) : null
  if (modal.type === 'handoff')
    return data.runtime &&
      s?.bot &&
      s.id === modal.id &&
      !s.groupRoom &&
      !s.archived &&
      !s.links.some((l) => l.group) ? (
      <Suspense fallback={null}>
        <ToDevelopment origin={modal.ref} from={modal.from} text={modal.text} session={s} />
      </Suspense>
    ) : null
  if (modal.type === 'memories')
    return (
      <Suspense fallback={null}>
        <MemoryDialog bot={modal.bot} />
      </Suspense>
    )
  if (modal.type === 'botAction')
    return s?.id === modal.id ? (
      <BotActionDialog origin={modal.origin} session={s} answer={modal.answer} />
    ) : null
  if (modal.type === 'settings')
    return s?.agent && s.id === modal.id ? <SettingsDialog session={s} custom={modal.custom} /> : null
  if (modal.type === 'diff') return <DiffDialog file={modal.file} />
  if (modal.type === 'team')
    return (
      <Suspense fallback={null}>
        <Team id={modal.id} answer={modal.answer} />
      </Suspense>
    )
  if (modal.type === 'member') return <MemberForm member={modal.member} />
  if (modal.type === 'bot')
    return (
      <Suspense fallback={null}>
        <BotForm
          bot={modal.bot}
          platform={modal.platform}
          groups={modal.groups}
          capabilities={modal.capabilities}
        />
      </Suspense>
    )
  if ((modal.type === 'platform' || modal.type === 'bindSelf') && data.connections)
    return <PlatformSetup modal={modal} configs={data.connections} />
  if (modal.type === 'platform') return <PlatformDialog p={modal.platform} />
  if (modal.type === 'rename') {
    const target = modal.target ?? (s && { id: s.id, title: sessionTitle(s), remote: false })
    return target ? <Rename {...target} /> : null
  }
  if (modal.type === 'sync' && s)
    return (
      <Dialog title={tr('同步会话')}>
        <div className="body stack">
          <p>
            {s.agent && data.me.role !== 'admin'
              ? tr('用已绑定的账号私聊机器人，发送下方指令可只读同步。请在网页提交开发任务。')
              : tr(
                  '用已绑定的办公账号私聊平台机器人，发送下方指令。后续消息和回复会在网页与关联私聊间同步。',
                )}
          </p>
          <Paste value={'!use ' + s.id} />
          {platforms.map((p) => {
            const linked = s.links.some((l) => l.platform === p)
            return (
              <div key={p} className="between">
                <span className="inline">
                  <Brand p={p} />
                  {tr(platformNames[p])}
                </span>
                {linked ? (
                  <button className="btn" onClick={() => act('update', { id: s.id, unlink: p })}>
                    {tr('解除同步')}
                  </button>
                ) : data.demo ? (
                  <button
                    className="btn"
                    onClick={() => act('simulate', { platform: p, text: '!use ' + s.id })}
                  >
                    {tr('模拟关联')}
                  </button>
                ) : (
                  <button className="btn" onClick={() => open({ type: 'platform', platform: p })}>
                    {platformStatus[data.platforms[p]]} {tr('· 查看')}
                  </button>
                )}
              </div>
            )
          })}
          {data.demo && (
            <p className="muted">{tr('演示数据不会发往真实平台。可在「平台接入」里模拟发送消息。')}</p>
          )}
        </div>
      </Dialog>
    )
  if (modal.type === 'preferences') return <SettingsCenter />
  if (modal.type === 'account')
    return (
      <Dialog title={tr('个人账号')}>
        <div className="body stack">
          <div className="between">
            {accountName(data.me)}
            <strong>{tr(roles[data.me.role])}</strong>
          </div>
          {platforms.map((p) => (
            <div className="between" key={p}>
              <Brand p={p} />
              {data.me.ids[p] || tr('未绑定')}
            </div>
          ))}
          <button className="btn" onClick={() => open({ type: 'preferences' })}>
            {tr('设置中心')}
          </button>
          <button className="btn" onClick={install}>
            <Smartphone />
            {tr('安装应用')}
          </button>
          {data.demo ? (
            <p className="muted">
              {tr('当前是独立演示环境。使用预设回复，重启后恢复示例数据，不会写入真实代码或发送外部消息。')}
            </p>
          ) : (
            <button className="btn" onClick={() => act('logout', {})}>
              <LogOut />
              {tr('退出登录')}
            </button>
          )}
        </div>
      </Dialog>
    )
  if (modal.type === 'install')
    return (
      <Dialog title={tr('安装 ') + brand.name}>
        <div className="body stack">
          <p role="status">
            {!window.isSecureContext
              ? tr('当前连接不支持安全上下文，无法启用系统通知和离线缓存。网页仍可使用。')
              : !('Notification' in window)
                ? tr('此浏览器不支持系统通知。')
                : tr('此浏览器支持系统通知，工作台所有者可在「任务提醒」里设置。')}
          </p>
          <p>
            {tr(
              '通过 HTTPS 打开网页。在 iPhone 或 iPad 上，用 Safari 的「分享」菜单选择「添加到主屏幕」。',
            )}
          </p>
          <p>{tr('在 Android 或电脑 Chrome 中，打开浏览器菜单，选择「安装应用」或「添加到主屏幕」。')}</p>
          <p className="muted">{tr('安装后可从桌面独立启动。发送消息时需要连接服务器。')}</p>
        </div>
      </Dialog>
    )
  if (data.runtime && remote.index?.peers) return <Devices peers={remote.index.peers} />
  return (
    <Dialog title={tr('运行设备')}>
      <div className="body stack">
        {(data.runtime || data.bridge) && (
          <>
            <div className="between">
              <h4>{data.runtime ? tr('本机设备') : tr('远程设备')}</h4>
              <button className="link" onClick={remote.refresh}>
                {tr('刷新')}
              </button>
            </div>
            {remote.error ? (
              <p className="error">{remote.error}</p>
            ) : remote.index?.machines.length ? (
              remote.index.machines.map((m) => (
                <div className="between" key={m.id}>
                  <Server size={18} />
                  <div className="grow">
                    <strong>{machineName(m)}</strong>
                    <p className="muted">
                      {m.os} · {m.roots.length} {tr('个项目')}
                    </p>
                  </div>
                  <button className="btn" onClick={() => open({ type: 'new', device: m.id })}>
                    {tr('新建会话')}
                  </button>
                </div>
              ))
            ) : (
              <p className="muted">
                {remote.index
                  ? data.runtime
                    ? tr('本机运行时不可用')
                    : tr('暂无在线设备，请检查远端连接。')
                  : tr('正在加载…')}
              </p>
            )}
            {data.bridge?.web && (
              <a
                className="outside"
                href={data.bridge.web + '/settings/machines'}
                target="_blank"
                rel="noreferrer"
              >
                {tr('管理远程设备')} <ArrowUpRight size={14} />
              </a>
            )}
            {!data.runtime && <hr />}
          </>
        )}
        {data.runtime ? (
          <p>
            {tr(
              '在「新建会话」中添加本机工作目录，也可以在启动时指定项目。只有发送消息后才会启动对应的 CLI。',
            )}
          </p>
        ) : (
          <>
            <div className="between">
              {tr('轻量执行端')}
              <strong>{data.worker || tr('离线')}</strong>
            </div>
            <div className="between">
              {tr('咨询执行端')}
              <strong>{data.botWorker ? tr('在线') : tr('离线')}</strong>
            </div>
            {data.demo ? (
              <p>
                {tr('当前为演示环境。预设执行端只展示示例数据。请在自托管服务中配置实际项目和 Agent。')}
              </p>
            ) : (
              <>
                <p>
                  {tr(
                    '请在开发机配置 .worker.env 中的 EGRI_URL、DEV_WORKER_KEY 和 PROJECTS，并确认已登录 Codex 或 Claude Code。',
                  )}
                </p>
                <Paste value="npm run worker" />
              </>
            )}
          </>
        )}
      </div>
    </Dialog>
  )
}
