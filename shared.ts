import { minimumIdleMinutes } from './timeouts.ts'
// Display identity only. Existing client storage, tokens and wire identifiers stay stable.
export const brand = { name: 'Egri', icon: '/egri.svg?v=3', groupCommand: '!egri' } as const

export const platforms = ['feishu'] as const
export type Platform = (typeof platforms)[number]
export const directHandlers = ['personal', 'model', 'claude'] as const
export function isPlatform(value: unknown): value is Platform {
  return platforms.some((p) => p === value)
}
export type PlatformConfig = {
  revision: string
  origin: 'empty' | 'page' | 'environment'
  enabled: boolean
  bot?: string
  unreadable?: boolean
  reactionFailed?: boolean
}
export type PlatformConfigs = Record<Platform, PlatformConfig>
export const platformNames = { feishu: '飞书' }
export const activityNames = {
  quiet: '静默',
  mention: '仅 @ 时',
  keyword: '关键词',
  smart: '疑问句',
  all: '每条都回',
}
export const replyPolicies = { auto: '自动回复', draft: '仅在工作台生成草稿', paused: '暂停平台回复' }
export const replyNames = { auto: '自动', chat: '对话', quote: '引用原消息', thread: '话题' }
export const roles = { admin: '管理员', dev: '开发者', botAdmin: '机器人管理员', member: '成员' }
export const agents = { codex: 'Codex', claude: 'Claude Code' }
export type Agent = keyof typeof agents
export const effortNames = {
  default: '默认',
  none: '关闭',
  minimal: '最低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最大',
  ultra: '极限',
} as const
export type Effort = keyof typeof effortNames
export type Level = Exclude<Effort, 'default'>
export type ModelChoice = { id: string; efforts: Level[] }
export type Catalog = Partial<Record<Agent, ModelChoice[]>>
export type SessionSettings = {
  model: string
  effort: Effort
  mode: 'edit' | 'review'
  instructions: string
}
export type RunInfo = Omit<SessionSettings, 'instructions'>
export const defaults: SessionSettings = { model: '', effort: 'default', mode: 'edit', instructions: '' }
export const modelPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}(?:\[1m\])?$/
export const fallback: Record<Agent, ModelChoice[]> = {
  codex: ['gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.3-codex'].map((id) => ({
    id,
    efforts: ['low', 'medium', 'high', 'xhigh'],
  })),
  claude: [
    { id: 'sonnet', efforts: ['low', 'medium', 'high'] },
    { id: 'opus', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'haiku', efforts: [] },
  ],
}
export function levels(catalog: Catalog, agent: Agent, id: string): Level[] {
  const models = catalog[agent] ?? fallback[agent]
  const match = models.find((m) => m.id === id)
  if (match) return match.efforts
  if (agent === 'claude' && /haiku/i.test(id)) return []
  const available = new Set(models.flatMap((m) => m.efforts))
  return (Object.keys(effortNames) as Level[]).filter((e) => available.has(e))
}
export function modeName(agent: Agent, mode: SessionSettings['mode']) {
  if (agent === 'claude') return mode === 'edit' ? '接受编辑' : '计划模式'
  return mode === 'edit' ? '工作区写入' : '只读'
}
export function modelName(agent: Agent, id: string) {
  if (!id) return '默认模型'
  if (agent === 'claude' && ['opus', 'sonnet', 'haiku'].includes(id))
    return id[0].toUpperCase() + id.slice(1)
  return id.replace(/^gpt-/, 'GPT-')
}
export const botRights = {
  configure: '基础配置',
  members: '分配使用人',
  groups: '调整指定群规则',
  knowledge: '编辑知识',
  skill: '编辑技能',
  review: '审核',
  publish: '发布与回滚',
} as const
export type BotRight = keyof typeof botRights
export type BotGrant = { bot: string; rights: BotRight[]; members: string[]; groups: string[] }
export type ProjectGrant = { project: string; run: boolean; write: boolean; models: string[] }
export const remoteRights = {
  files: '浏览文件',
  send: '发送任务',
  models: '调整模型',
  approve: '处理审批',
} as const
export type RemoteRight = keyof typeof remoteRights
export function development(user: Member) {
  return user.enabled && (user.role === 'dev' || user.role === 'admin')
}
export function botRight(user: Member, bot: string, right: BotRight) {
  return (
    user.enabled &&
    (user.role === 'admin' ||
      (user.role === 'botAdmin' &&
        !!user.botGrants?.some((g) => g.bot === bot && g.rights.includes(right))))
  )
}
export type Member = {
  botGrants?: BotGrant[]
  projectGrants?: ProjectGrant[]
  remoteRights?: RemoteRight[]
  grantVersion?: string
  id: string
  name: string
  role: keyof typeof roles
  enabled: boolean
  ids: Partial<Record<Platform, string>>
}
export const participationModes = {
  off: '仅被 @ 时',
  low: '低 · 明确求助',
  medium: '中 · 疑问与求助',
  high: '高 · 也关注阻塞和风险',
} as const
export type Participation = keyof typeof participationModes
export function participationSeconds(rule: GroupPolicy) {
  const mode = rule.participation ?? 'off'
  return Math.max({ off: 0, low: 600, medium: 120, high: 30 }[mode], rule.cooldown ?? 0)
}
export type GroupMemory = {
  id: string
  chat: string
  title: string
  summary: string
  decisions: string[]
  tasks: string[]
  updated: number
  threaded: boolean
}
const help =
  /求助|求解|求教|请教(?:一下|下|各位|大家)|(?:有没有人|有人|谁|哪位|大神|大佬|大家|麻烦|能否|能不能|可以|能|请).{0,12}帮(?:忙|我|下|看|分析|排查|解释)|(?:^|[\s，,。！!])帮忙(?:看|查|分析|排查|解释)|\b(?:need help|can (?:anyone|somebody|someone) help|please help)\b/i
const question = /[?？]|请问|怎么|如何|为什么|哪位知道|求推荐|有没有办法/
const risk = /阻塞|卡住|故障|报警|告警|线上异常|报错|失败了|不可用|宕机|\b(?:blocked|outage|incident)\b/i
const unsafe =
  /(?:请|帮|麻烦|直接|代我|替我|求助).{0,15}(?:改动|修改|写入|删除|提交|合并|部署|执行|推送|发布|重启|发送|审批|授权)(?!失败|报错|问题|异常|超时|错误|故障|流程|日志|时)|\b(?:run|execute|deploy|delete|commit|push|merge|restart)\b/i
const resolved = /已经解决|已解决|不用回复|不用了|搞定了|不需要帮|解决了|不用看了|无需回复|不必回复|已处理/
export function participationAllowed(input: string) {
  const text = input.trim()
  if (
    text.length < 4 ||
    text.length > 2000 ||
    /^[!！/@]|@_user_|@所有人|我(?:来|可以|能)帮|感谢.{0,8}帮/.test(text) ||
    resolved.test(text) ||
    unsafe.test(text)
  )
    return false
  return true
}
export function participationPreview(mode: Participation, input: string) {
  if (mode === 'off' || !participationAllowed(input)) return false
  const text = input.trim()
  return help.test(text) || (mode !== 'low' && question.test(text)) || (mode === 'high' && risk.test(text))
}
export type GroupPolicy = {
  activity: keyof typeof activityNames
  keywords?: string
  cooldown?: number
  groupContext?: boolean
  summaryDays?: number
  summaryLimit?: number
  memory?: boolean
  participation?: Participation
  reply: keyof typeof replyNames
}
export type Rule = GroupPolicy & { platform: Platform; chat: string }

export const groupHistoryLimits = { days: 30, messages: 200 } as const
export function groupSummaryWindow(rule: Pick<GroupPolicy, 'summaryDays' | 'summaryLimit'>) {
  return {
    days: rule.summaryDays ?? 1,
    limit: rule.summaryLimit ?? 30,
  }
}

export function personalGroupDefaults(): GroupPolicy {
  return {
    activity: 'mention',
    groupContext: true,
    memory: true,
    participation: 'low',
    cooldown: 3,
    reply: 'auto',
  }
}
export const memoryPageSize = 30
export const memoryKinds = {
  preference: '个人偏好',
  profile: '身份与职责',
  project: '项目事实',
  decision: '决策',
  task: '待办',
  lesson: '经验',
  relation: '关系',
}
export type MemoryKind = keyof typeof memoryKinds
export type PrivateSkill = { name: string; content: string }
export type AgentMemory = {
  localOnly?: boolean
  skill?: PrivateSkill
  id: string
  kind: MemoryKind
  text: string
  source: 'manual' | 'explicit' | 'auto'
  updated: number
}
export type MemoryUndo = { version: number; action: 'updated' | 'merged' | 'retired'; count: number }
export type MemoryReview = { id: string; kind: MemoryKind; before: string; after: string }
export type MemoryPage = {
  items: AgentMemory[]
  total: number
  undo?: MemoryUndo
  reviews?: MemoryReview[]
  reviewCount?: number
}
export type MemoryTrace = {
  proposed?: number
  merged?: number
  retired?: boolean
  retrieval?: { mode: 'semantic' | 'keyword' | 'partial'; total: number; selected: number }
  usage?: TurnUsage
  state?:
    | 'pending'
    | 'checked'
    | 'review'
    | 'updated'
    | 'merged'
    | 'forgotten'
    | 'conflict'
    | 'unavailable'
    | 'stale'
  savedVersion?: number
  used: { id: string; updated: number }[]
  saved?: string
  skipped?: boolean
}
export const assistantBounds = {
  groupChars: { min: 1000, max: 120000 },
  groupLineChars: { min: 100, max: 12000 },
  searchMessages: { min: 0, max: 500 },
  idleMinutes: { min: minimumIdleMinutes, max: 120 },
  bashSeconds: { min: minimumIdleMinutes * 60, max: 7200 },
  toolChars: { min: 1000, max: 64000 },
  historyChars: { min: 0, max: 120000 },
  historyMessages: { min: 1, max: 100 },
}
export type EffectiveLimits = Record<keyof typeof assistantBounds, number>
// Earlier installations only saved the four original fields.
type OptionalLimit = 'searchMessages' | 'idleMinutes' | 'groupChars' | 'groupLineChars'
export type AssistantLimits = Omit<EffectiveLimits, OptionalLimit> &
  Partial<Pick<EffectiveLimits, OptionalLimit>> & {
    /** Read old settings for concurrent edit checks only. Never apply a web deadline. */
    webSeconds?: number
  }
export const assistantDefaults: EffectiveLimits = {
  groupChars: 48000,
  groupLineChars: 4800,
  searchMessages: 200,
  idleMinutes: minimumIdleMinutes,
  bashSeconds: minimumIdleMinutes * 60,
  toolChars: 48000,
  historyChars: 48000,
  historyMessages: 40,
}
export function assistantLimits(bot: Pick<Bot, 'assistantLimits' | 'context'>): EffectiveLimits {
  const { webSeconds: _obsolete, ...saved } = bot.assistantLimits ?? {}
  return {
    ...assistantDefaults,
    // Keep explicitly bounded legacy configurations on their original window.
    searchMessages: bot.assistantLimits ? 0 : assistantDefaults.searchMessages,
    historyMessages:
      bot.context === 'current' ? 1 : bot.context === 'short' ? 5 : assistantDefaults.historyMessages,
    ...saved,
  }
}
export function searchWindow(limits: EffectiveLimits) {
  return limits.historyChars && limits.historyMessages > 5 ? limits.searchMessages : 0
}
export function validAssistantLimits(limits: AssistantLimits) {
  return (Object.keys(assistantBounds) as (keyof EffectiveLimits)[]).every((key) => {
    const { min, max } = assistantBounds[key]
    const value = limits[key]
    if (value === undefined)
      return ['idleMinutes', 'groupChars', 'groupLineChars', 'searchMessages'].includes(key)
    return Number.isInteger(value) && value >= min && value <= max
  })
}
export const assistantToolDefaults = {
  bash: true,
  skills: true,
  environment: true,
  dispatch: true,
  schedules: true,
}
export type AssistantTools = typeof assistantToolDefaults
export function assistantTools(bot: Pick<Bot, 'privateTools' | 'assistantTools'>): AssistantTools {
  return bot.privateTools === false
    ? { bash: false, skills: false, environment: false, dispatch: false, schedules: false }
    : (bot.assistantTools ?? assistantToolDefaults)
}
export type AssistantHost = {
  bound: boolean
  groups: boolean
  groupSkills?: { granted: number; invalid: number }
  dispatchModel?: string
  ready: boolean
  reads: boolean
  sandbox: boolean
  projects: number
  skills: number
  environment: 'disabled' | 'skill' | 'native' | 'strict' | 'unavailable' | 'changed'
  memory: boolean
  dispatch: boolean
  schedules: boolean
  agents: string[]
}
export type McpGrant = { id: string; revision: string; tools: string[] }
export type NetworkScope = 'owner' | 'group' | 'scheduled'
export type NetworkGrant = { search: boolean; fetch: boolean; servers: McpGrant[] }
export type AssistantNetwork = Record<NetworkScope, NetworkGrant> & { bash: boolean }
export function networkDefaults(): AssistantNetwork {
  const empty = () => ({ search: false, fetch: false, servers: [] })
  return { owner: empty(), group: empty(), scheduled: empty(), bash: false }
}
export type Bot = {
  assistantNetwork?: AssistantNetwork
  assistantTools?: AssistantTools
  assistantLimits?: AssistantLimits
  groupGrantRevision?: string
  teamReview?: { required: boolean; revision: string }
  localTeam?: boolean
  privateTools?: boolean
  avatar?: string
  context?: 'current' | 'short' | 'standard'
  persona?: { private?: string; group?: string }
  privateMemory?: 'off' | 'manual' | 'auto'
  model?: string
  id: string
  name: string
  backend: 'faq' | 'model' | 'claude' | 'personal'
  policy?: keyof typeof replyPolicies
  prompt: string
  skills: { name: string; content: string }[]
  users: string[]
  defaultGroupRule?: GroupPolicy
  rules: Rule[]
  enabled: boolean
}
export type BotModelChoice = { backend: Exclude<Bot['backend'], 'faq'>; id: string }
export function canSelectBotModel(
  user: Member,
  backend: Bot['backend'],
): backend is BotModelChoice['backend'] {
  return (
    user.enabled &&
    user.role === 'admin' &&
    backend !== 'faq' &&
    (backend !== 'personal' || user.id === 'admin')
  )
}
export type Channel = { platform: Platform; chat: string; thread?: string; quote?: string; group?: boolean }
export type Change = { path: string; added: number; removed: number; patch: string }
export const codeLimits = { files: 24, bytes: 1024 * 1024, fileBytes: 128 * 1024 }
export type CodeCatalog = { commit: string; entries: { path: string; bytes: number }[] }
export type CodeScope = { directory: string; commit: string; paths: string[] }
export type CodeRange = { path: string; start: number; end: number }
export type CodeEvidence = { commit: string; ranges: CodeRange[] }
export type RepositoryBranch = { name: string; commit: string }
export type RepositoryRemote = { name: string; fingerprint: string }
export type RepositoryInfo = {
  children?: string[]
  rootUnavailable?: boolean
  commit: string
  files: number
  snapshots?: RepositoryBranch[]
  branches: RepositoryBranch[]
  current?: string
  remotes: RepositoryRemote[]
}
// Exceptions invert the default for this audience only. Member IDs are Egri accounts.
export type SharedRepository = {
  directory: string
  name: string
  description?: string
  commit: string
  pinnedFrom?: string
  branch?: string
  remote?: RepositoryRemote
  visible: boolean
  members: string[]
  groups: string[]
}
export type RepositoryAccess = {
  id: string
  revision: string
  defaultVisible?: boolean
  repositories: SharedRepository[]
}
export type Session = {
  defaultTitle?: true
  id: string
  title: string
  owner: string
  bot?: string
  botModel?: BotModelChoice
  inbox?: Platform
  groupRoom?: boolean
  code?: CodeScope
  codeVersion?: string
  tasks?: {
    id: string
    acceptance?: string
    origin?: string
    title: string
    done: boolean
    paused?: boolean
    resumedAt?: number
    remembered?: number
    updated?: number
  }[]
  agent?: Agent
  settings?: SessionSettings
  activeRun?: RunInfo
  project?: string
  branch?: string
  links: Channel[]
  updated: number
  status: 'idle' | 'waiting' | 'running' | 'failed'
  progress: string[]
  changes: Change[]
  archived?: boolean
  notice?: string
}
export type DeliveryState = 'retrying' | 'sending' | 'sent' | 'notified' | 'failed' | 'skipped' | 'unknown'
export const pictureLimits = { default: 20, max: 100 } as const
export const pictureLimitMessage = (limit: number) => '每条消息最多添加 ' + limit + ' 张图片'
export const pictureBytes = 10 * 1024 * 1024
export const picturePrompt = '请分析所附图片。'
export type VisionImage = { mime: 'image/jpeg' | 'image/png'; data: string }
export type Message = {
  groupActivity?: 'summary' | 'write'
  taskReceipt?: true
  ownerActivity?: true
  ownerConfig?: string
  mrReview?: true
  draftReason?: string
  dispatchReceipt?: true
  usage?: TurnUsage
  memory?: MemoryTrace
  imageIds?: string[]
  delivery?: { platform: Platform; state: DeliveryState }
  codeVersion?: string
  evidence?: CodeEvidence
  draft?: boolean
  id: string
  role: 'user' | 'assistant' | 'error'
  source: Platform | 'web'
  body: string
  after?: string
  run?: RunInfo
  time: number
  steps?: string[]
  changes?: Change[]
}
export type Source = {
  imageKeys?: string[]
  platform: Platform
  id: string
  sender: string
  chat: string
  group: boolean
  mention: boolean
  addressed?: boolean
  root?: string
  parent?: string
  threadId?: string
  created?: number
  text: string
}
export type PlatformRecord = Pick<
  Session,
  'id' | 'title' | 'updated' | 'status' | 'inbox' | 'bot' | 'archived'
> & { group: boolean }
export type GroupRequest = {
  id: string
  chat: string
  sender: string
  applicant?: string
  bot: string
  question: string
  created: number
}
// Explicitly granted per turn. These names never grant access to shell, plugins or recipients.
export const assistantActions = [
  'egri_memory',
  'egri_task',
  'egri_privacy',
  'egri_reply',
  'egri_participate',
  'egri_topics',
  'egri_sources',
] as const
export type AssistantAction = (typeof assistantActions)[number]
export type Job = {
  assistantTools?: AssistantAction[]
  workerMinutes?: number
  idleOnly?: true
  delegated?: boolean
  botModel?: string
  images?: VisionImage[]
  id: string
  session: string
  agent: Agent
  settings?: SessionSettings
  project?: string
  resume?: string
  prompt: string
  system?: string
}
export const retryingModel = '正在重试连接模型服务'
export const limitedModel = '模型服务限流，正在等待重试'
export type Result = {
  assistantCalls?: Partial<Record<AssistantAction, Record<string, unknown>>>
  usage?: TurnUsage
  answer?: string
  error?: string
  reviewTimeout?: 'reviewIdle'
  failure?:
    | 'connection'
    | 'timeout'
    | 'assistantIdle'
    | 'configuredIdle'
    | 'image'
    | 'limited'
    | 'format'
    | 'toolProtocol'
  resume?: string
  changes?: Change[]
  branch?: string
}
export type Project = { name: string; branch: string }
export type Snapshot = {
  timeouts?: import('./timeouts.ts').TimeoutSettings
  pictureLimit: number
  repositoryAccess?: { epoch: string; rules: RepositoryAccess[] }
  groupPending?: number
  runtime?: boolean
  personalAssistant?: boolean
  bridge?: { web: string }
  revision: string
  demo: boolean
  managedBots?: { id: string; name: string }[]
  me: Member
  members: Member[]
  bots: Bot[]
  sessions: Session[]
  messages: Message[]
  selected: string
  connections?: PlatformConfigs
  platforms: Record<Platform, 'offline' | 'online' | 'connecting' | 'error'>
  projects: Project[]
  agents: Agent[]
  models: Catalog
  worker: string
  botWorker: boolean
  model: string
}

const builtInLabels = {
  codex: 'Codex',
  claude: 'Claude Code',
  copilot: 'GitHub Copilot',
  cursor: 'Cursor',
  opencode: 'OpenCode',
  agy: 'Antigravity',
  grok: 'Grok',
  kimi: 'Kimi',
  pi: 'Pi',
  dsh: 'DeepSeek',
}
export type AcpAgent = `acp:${string}`
export function isAcpPlugin(id: unknown): id is AcpAgent {
  return typeof id === 'string' && /^acp:[a-z][a-z0-9-]{0,47}$/.test(id)
}
export type PluginCapabilities = {
  version?: string
  loadSession: boolean
  image: boolean
  model?: boolean
  guarded?: boolean
  approval?: boolean
  metered?: boolean
  cancelled?: boolean
}
export type PluginInfo = {
  name: string
  revision: string
  profile?: 'pi'
  capabilities?: PluginCapabilities
}
export function pluginPermission(plugin?: PluginInfo) {
  if (plugin?.profile === 'pi')
    return plugin.capabilities?.guarded ? '写入与命令逐次审批' : '逐次审批 · 启动时校验'
  return plugin?.capabilities?.approval ? '插件请求时审批' : '跟随插件'
}
export const remoteAgents: typeof builtInLabels & Partial<Record<AcpAgent, string>> = builtInLabels
export type RemoteAgent = keyof typeof remoteAgents
export function agentName(s: Pick<RemoteSession, 'agent' | 'plugin'>) {
  return s.plugin?.name ?? remoteAgents[s.agent] ?? s.agent
}
export const nativeAgents = ['claude', 'codex', 'opencode'] as const
export type NativeEntry = {
  id: string
  title: string
  preview: string
  modified: number
  count?: number
  existing?: { id: string; active: boolean }
}
export type HistoryCursor = { at: number; seq: number; epoch: number }
export type MessagePage = { messages: RemoteMessage[]; before?: HistoryCursor; epoch?: number }
export type RemoteModel = {
  id: string
  efforts: string[]
  label?: string
  configured?: boolean
  aliasFor?: string
  hidden?: boolean
}
export type RemoteCatalog = {
  models: RemoteModel[]
  defaultEfforts?: string[]
}
export function remoteEfforts(agent: RemoteAgent | undefined, catalog: RemoteCatalog, model: string) {
  const levels = model ? catalog.models.find((m) => m.id === model)?.efforts : catalog.defaultEfforts
  if (levels) return levels
  if (!agent || isAcpPlugin(agent) || ['cursor', 'dsh', 'opencode', 'codex', 'claude'].includes(agent))
    return []
  return ['low', 'medium', 'high', 'xhigh', 'max']
}
// Only the owner’s direct development sessions can opt into elevated CLI access.
export const attachmentBytes = 12 * 1024 * 1024
export function validAttachment(name: string) {
  return (
    name.length <= 120 &&
    /^[\p{L}\p{N}_][\p{L}\p{N}()_. -]*\.(txt|md|csv|tsv|ts|tsx|js|jsx|py|go|rs|java|css|log|json|yaml|yml|xml|sql|toml|pdf|zip|docx|xlsx|pptx)$/iu.test(
      name,
    ) &&
    !/secret|credential|auth\.json|password|token|private[_. -]?key/i.test(name)
  )
}

export type NativeExtension = {
  kind: 'skill' | 'mcp' | 'command'
  name: string
  server?: string
  via: string
  insert?: string
}
export const nativePermissions: Partial<Record<RemoteAgent, Record<string, string>>> = {
  codex: { default: '默认审批', 'read-only': '只读', 'full-access': 'Full Access' },
  claude: { default: '默认审批', acceptEdits: '接受编辑', plan: '计划模式', 'full-access': 'Full Access' },
  opencode: { default: '跟随 CLI', build: 'Build', plan: 'Plan' },
}
// Only a separately confirmed personal Feishu topic can inherit Full Access.
export function nativeChannelPermission(permission: string, platform: Platform, feishuFull = false) {
  if (permission !== 'full-access') return permission
  return platform === 'feishu' && feishuFull ? permission : 'default'
}
export const permissions: Partial<Record<RemoteAgent, Record<string, string>>> = {
  codex: { default: '默认审批', 'read-only': '只读', autoReview: '自动审查' },
  claude: { default: '默认审批', acceptEdits: '接受编辑', plan: '计划模式' },
  opencode: { default: '默认审批', plan: '计划模式' },
  copilot: { default: '默认审批', 'read-only': '只读' },
  agy: { 'request-review': '请求审查', acceptEdits: '接受编辑', plan: '计划模式' },
  cursor: { default: '默认审批', plan: '计划模式', ask: '问答' },
  grok: { default: '默认审批', 'read-only': '只读' },
  kimi: { default: '默认审批', plan: '计划模式' },
}
export type RemoteMachine = {
  id: string
  name: string
  os: string
  roots: string[]
  playground?: string
  canPickProject?: boolean
  canEnterProject?: boolean
  removableProjects?: string[]
}
export const queueLimit = 12
export type FollowUp = {
  zone?: string
  imageTopic?: string
  imageIds?: string[]
  id: string
  text: string
  time: number
  source?: Platform
}
export type FollowUpQueue = {
  revision: string
  items: FollowUp[]
  paused?: string
  steering?: { item: string; state: 'waiting' | 'sending' | 'unknown' }
}
export type TopicState = 'unknown' | 'retrying' | 'waiting' | 'ready' | 'failed'
export const cadences = {
  cron: '自定义周期',
  once: '仅一次',
  hourly: '每小时',
  daily: '每天',
  weekdays: '周一至周五',
  weekly: '每周',
} as const
export type Timing = {
  zone: string
  date?: string
  weekday?: number
} & (
  | { cadence: Exclude<keyof typeof cadences, 'cron'>; time: string }
  | {
      cadence: 'cron'
      expression: string
      skipDates?: string[]
      extraTimes?: string[]
      from?: string
      until?: string
      time?: never
    }
)
// Only substitute numbered slots in the original template, never in user values.
export function formatMessage(template: string, ...values: (string | number)[]) {
  if (!values.length) return template
  return template.replace(/\{(\d+)\}/g, (slot, index) => {
    const value = values[Number(index)]
    return value === undefined ? slot : String(value)
  })
}

type Translate = typeof formatMessage
const scheduleDays = ['日', '一', '二', '三', '四', '五', '六', '日']
const scheduleOrdinals = ['第一', '第二', '第三', '第四', '第五']

// Display common structured schedules without relying on the model's paraphrase.
function cronLabel(expression: string, tr: Translate) {
  const [minute, hour, day, month, weekday] = expression.trim().split(/\s+/)
  const raw = 'Cron ' + expression
  if (month !== '*' || !/^\d+$/.test(hour) || !/^\d+$/.test(minute)) return raw
  const time = hour.padStart(2, '0') + ':' + minute.padStart(2, '0')
  if (weekday === '*') {
    if (day === '*') return tr('每天 {0}', time)
    if (day === 'L') return tr('每月最后一天 {0}', time)
    if (day === 'LW') return tr('每月最后一个工作日（按周一至周五） {0}', time)
    if (/^\d+$/.test(day)) return tr('每月 {0} 日 {1}', day, time)
  }
  if (day !== '*') return raw
  if (weekday === '1-5') return tr('周一至周五 {0}', time)
  const nth = /^([0-7])#([1-5]|L)$/.exec(weekday)
  if (nth) {
    const ordinal = nth[2] === 'L' ? '最后' : scheduleOrdinals[Number(nth[2]) - 1]
    return tr('每月{0}个周{1} {2}', tr(ordinal), tr(scheduleDays[Number(nth[1])]), time)
  }
  if (/^[0-7](,[0-7])*$/.test(weekday)) {
    const days = weekday.split(',').map((d) => tr(scheduleDays[Number(d)]))
    return tr('每周{0} {1}', days.join(tr('、')), time)
  }
  return raw
}
export function timingLabel(t: Timing, tr: Translate = formatMessage) {
  switch (t.cadence) {
    case 'cron':
      return [
        cronLabel(t.expression, tr),
        t.skipDates?.length ? tr('跳过 {0}', t.skipDates.join(tr('、'))) : '',
        t.extraTimes?.length ? tr('加开 {0}', t.extraTimes.join(tr('、')).replaceAll('T', ' ')) : '',
        t.from && tr('{0} 起', t.from),
        t.until && tr('至 {0}', t.until),
      ]
        .filter(Boolean)
        .join(' · ')
    case 'hourly':
      return tr('每小时 {0} 分', t.time.slice(3))
    case 'daily':
      return tr('每天 {0}', t.time)
    case 'weekdays':
      return tr('周一至周五 {0}', t.time)
    case 'weekly':
      return tr('每周{0} {1}', tr(scheduleDays[t.weekday!]), t.time)
    case 'once':
      return t.date + ' ' + t.time
  }
}
export const scheduleStates = {
  running: '执行中',
  done: '已完成',
  denied: '审批被拒绝',
  failed: '执行失败',
  interrupted: '已中断',
  missed: '已错过',
  blocked: '未能启动',
} as const
export type Schedule = {
  id: string
  session: string
  revision: string
  text: string
  timing: Timing
  next?: number
  status: 'active' | 'paused' | 'completed'
  history: {
    at: number
    ended?: number
    planned: number
    state: keyof typeof scheduleStates
    turn?: string
    reason?: string
  }[]
  binding: string
}
// Include the topic revision, never a private platform address or account secret.
export function scheduleBinding(s: RemoteSession) {
  return JSON.stringify([
    s.agent,
    s.directory,
    s.model,
    s.permission,
    s.effort,
    s.links,
    s.feishuAccess?.revision,
  ])
}
export function manualCompact(agent: RemoteAgent, text: string) {
  return agent === 'claude' && /^\/compact(?:\s|$)/.test(text.trimStart())
}

export function manualPlan(agent: RemoteAgent, text: string) {
  return agent === 'claude' && /^\/plan(?:\s|$)/.test(text.trimStart())
}

export function runtimePermissionLabel(s: RemoteSession) {
  if (isAcpPlugin(s.agent)) return pluginPermission(s.plugin)
  const mode = s.runningPermission ?? s.permission
  if (mode === 'read-only') return '只读'
  return (
    nativePermissions[s.agent]?.[mode] ??
    (mode === 'auto' ? '自动审批' : mode === 'dontAsk' ? '不询问' : '权限未知')
  )
}

export type TaskTail = { output: string; truncated: boolean; bytes: number }
export type ActiveWork = {
  id: string
  kind: '命令' | '子任务' | '任务' | '监控' | '工作流' | 'MCP 工具'
  background: boolean
  parent?: string
  state?: 'pending' | 'running' | 'paused'
  tools?: number
  tokens?: number
  readable?: true
  title?: string
  elapsedMs: number
}
export type RemoteSession = {
  continuation?: {
    trigger: 'restart' | 'exit'
    state: 'checking' | 'running' | 'completed' | 'blocked'
    completed: number
  }
  named?: boolean
  workNow?: {
    elapsedMs: number
    jobs: ActiveWork[]
    sinceProgressMs?: number
    waitingFor?: 'approval' | 'answer' | 'verify' | RunProgress['phase']
  }
  plugin?: PluginInfo
  snapshotNote?: string
  compactModel?: string
  runningTurn?: string
  steering?: 'ready' | 'tool'
  runningPermission?: string
  topics?: Partial<Record<Platform, TopicState>>
  feishuAccess?: { revision: string; full: boolean }
  queuedCount?: number
  queuePaused?: boolean
  nativeId?: string
  imported?: boolean
  archived?: boolean
  id: string
  title: string
  directory: string
  machine: string
  agent: RemoteAgent
  updated: number
  active: boolean
  thinking: boolean
  local: boolean
  pending: number
  awaitingAnswer?: boolean
  model: string
  effort: string
  permission: string
  collaboration: string
  tier: string
  links: Platform[]
}
export type ApprovalScope = {
  agent: (typeof nativeAgents)[number] | AcpAgent
  piGuard?: true
  entry: 'web' | 'topic' | 'private' | 'schedule' | 'draft' | 'device'
  configured: string
  granted: string
  requested: string
  reported?: string
  child?: boolean
  parent?: string
  call?: string
  reason?: 'plan' | 'argument' | 'rule' | 'mode' | 'sandbox'
}

export function approvalSummary(scope: ApprovalScope, tr: (s: string) => string = (s) => s) {
  if (scope.piGuard) return tr('网页 · Pi 审批扩展已验证。只允许本次操作，拒绝将停止本轮。')
  const entry = {
    web: '网页',
    device: '跨设备',
    topic: '飞书话题',
    private: '本人私聊派发',
    schedule: '定时任务',
    draft: '交接草稿',
  }[scope.entry]
  const mode = (key: string) =>
    isAcpPlugin(scope.agent) && key === 'default'
      ? '跟随插件'
      : (nativePermissions[scope.agent]?.[key] ??
        ({ 'read-only': '只读', auto: '自动审批', dontAsk: '不询问' } as Record<string, string>)[key] ??
        '未知')
  const reason =
    scope.reason &&
    {
      plan: '请求退出计划模式',
      argument: 'CLI 说明见请求参数',
      rule: 'CLI 权限规则',
      mode: 'CLI 权限模式',
      sandbox: 'CLI 沙箱限制',
    }[scope.reason]
  return [
    tr(entry) +
      ' · ' +
      (remoteAgents[scope.agent] ?? scope.agent) +
      (scope.child ? ' ' + tr('子任务') : ''),
    scope.configured !== scope.granted && tr('会话设置') + ' ' + tr(mode(scope.configured)),
    scope.requested !== scope.granted && tr('入口授权') + ' ' + tr(mode(scope.granted)),
    tr('本轮下发') + ' ' + tr(mode(scope.requested)),
    scope.reported ? tr('主会话回报') + ' ' + tr(mode(scope.reported)) : tr('CLI 未回报实际模式'),
    tr(reason || 'CLI 未提供审批原因'),
  ]
    .filter(Boolean)
    .join(' · ')
}
export type ApprovalAudit = {
  scope?: ApprovalScope
  request: string
  origin: 'web' | 'feishu'
  source: 'web' | 'feishu-card' | 'feishu-command' | 'timeout' | 'withdrawn' | 'stopped'
  result: 'allowed' | 'rejected' | 'expired' | 'closed'
  at: number
  digest: string
}
export type ToolStep = {
  nativeTimeout?: true
  audit?: ApprovalAudit
  name: string
  status: 'running' | 'completed' | 'failed' | 'denied' | 'interrupted' | 'unknown'
  revision: number
  child?: boolean
  input?: string
  output?: string
  command?: string
  approval?: string
  durationMs?: number
  exitCode?: number
}
export const toolStatus: Record<ToolStep['status'], string> = {
  running: '执行中',
  completed: '已完成',
  failed: '执行失败',
  denied: '已拒绝',
  interrupted: '已中断',
  unknown: '未收到结果',
}
export type TurnUsage = {
  pluginModel?: string
  usd?: number
  retries?: number
  claudeModel?: { requested: string; id: string }
  nativeAutoCompact?: { enabled: boolean; threshold?: number }
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  context?: number
  limit?: number
  breakdown?: { label: string; tokens: number }[]
  elapsedMs?: number
  cumulative?: { input: number; output: number; turns: number }
}
export type RemoteMessage = {
  scheduleReceipt?: boolean
  scheduled?: boolean
  steeredInto?: string
  imageTopic?: string
  imageIds?: string[]
  step?: ToolStep
  // Present only in compact workbench pages. The full step is fetched by session and seq.
  stepPreview?: string
  codex?: { thread: string; origin: 'import' | 'native' }
  seq?: number
  live?: boolean
  source?: Platform
  id: string
  time: number
  role: 'user' | 'agent' | 'tool' | 'error'
  text: string
  queued?: boolean
}
export type AgentQuestion = {
  header?: string
  question: string
  options: { label: string; description?: string; preview?: string }[]
  multiSelect: boolean
  custom: boolean
  min?: number
  max?: number
}
export type QuestionAnswer = { selected: number[]; text?: string }
export type RemoteApproval = {
  scope?: ApprovalScope
  id: string
  tool: string
  args: string
  interactive: boolean
  hint?: string
  questions?: AgentQuestion[]
}
export type RemoteIndex = {
  machines: RemoteMachine[]
  sessions: RemoteSession[]
  peers?: import('./server/devices/directory.ts').DeviceView & { port: number }
}
export type ReviewDraft = {
  personal?: boolean
  work?: string[]
  id: string
  revision: string
  text: string
}
export type Compaction = {
  state: 'running' | 'completed' | 'failed' | 'interrupted' | 'unknown'
  model?: string
  historical?: boolean
  recovery?: { reason: string; elapsedMs: number; retries: number; resumed?: boolean }
  elapsedMs: number
  retries: number
  reason?: string
}
export type RunProgress = {
  unconfirmed?: boolean
  background?: number
  executing?: number
  bashTimeoutMs?: number
  phase:
    | 'starting'
    | 'waiting'
    | 'responding'
    | 'thinking'
    | 'preparing'
    | 'tool'
    | 'retrying'
    | 'throttled'
    | 'compacting'
    | 'finishing'
    | 'background'
  elapsedMs: number
  steps: number
}
export type ReviewMetrics = {
  preparedMs?: number
  firstAgentMs?: number
  toolMs: number
  tools: number
  repeated: number
  gateway?: {
    requests: number
    errors: number
    ms: number
    tokens?: number
    cached?: number
    reasoning?: number
  }
}
export type DispatchSummary = {
  waitMs?: number
  executionMs?: number
  deliveryMs?: number
  delivery?: DeliveryState
  result?: string
  routing?: { attempts: number; tokens?: number; cached?: number; usd?: number }
}
export type TurnOutcome = {
  background?: number
  steps?: { name: string; status: 'completed' | 'failed' | 'uncertain' | 'denied' }[]
  elapsedMs?: number
  completed: number
  failed: number
  uncertain: number
  last?: string
  approvals: number
  questions: number
  restart: boolean
  manual?: boolean
  files?: number
}
export type RemoteDetail = MessagePage & {
  deadline?: { idleMs: number }
  outcome?: TurnOutcome
  isolatedReview?: boolean
  mergeRequests?: { repo: string; number: number; url: string }[]
  reviewMetrics?: ReviewMetrics
  dispatch?: DispatchSummary
  compaction?: Compaction
  progress?: RunProgress
  interrupted?: boolean
  missingReply?: boolean
  reviewDraft?: ReviewDraft
  usage?: TurnUsage
  queue?: FollowUpQueue
  session: RemoteSession
  approvals: RemoteApproval[]
  todos: { content: string; status: string }[]
  tokens?: { input: number; output: number; context: number; limit: number }
}
export const projectImage = (path: string) => /\.(?:png|jpe?g|webp|gif)$/i.test(path)
export const prototypeFile = (path: string) => /\.html?$/i.test(path)
export type RepoStatus = { name: string; branch?: string; changes: number; unavailable?: boolean }
export type RemoteFiles = {
  repositories?: RepoStatus[]
  image?: string
  version?: string
  entries?: { name: string; type: string }[]
  text?: string
  diffs?: { repository?: string; path: string; staged: boolean; added: string; removed: string }[]
}

export type TurnFile = {
  turn: string
  created: number
  path: string
  version: string
  kind: '新增' | '修改' | '删除'
  concurrent: number
}
export type TurnFilePreview = { diff: string; reason?: string }
