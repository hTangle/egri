import type {
  ActiveWork,
  TaskTail,
  ApprovalScope,
  PluginCapabilities,
  VisionImage,
  nativeAgents,
  AcpAgent,
  ToolStep,
  RunProgress,
  Compaction,
  TurnUsage,
  AgentQuestion,
  QuestionAnswer,
} from '../../shared.ts'

export type NativeAgent = (typeof nativeAgents)[number]
export type RuntimeAgent = NativeAgent | AcpAgent
export type Frame = Record<string, unknown>
export function obj(value: unknown): Frame {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Frame) : {}
}
export const str = (value: unknown) => (typeof value === 'string' ? value : '')
export type Prompt = {
  enableTodoTools?: true
  nativeTiming?: import('../../timeouts.ts').NativeTiming
  continuation?: true
  plugin?: { name: string; args: string[]; profile?: 'pi' }
  deviceTask?: true
  privateTask?: true
  reviewWork?: {
    focus?: string
    overview?: boolean
    peers?: string[]
    decisionInstruction?: string
    snapshot?: (revision: string) => void
    inspect?: (root: string) => Promise<void>
    context?: string
    dependencies?: (signal: AbortSignal) => Promise<string>
    sourceOnly: boolean
    bundle?: import('./review.ts').ReviewBundle
    guard: () => void
  }
  reviewRange?: string
  reviewMrs?: import('../code/merge-request.ts').ReviewPin[]
  codexGateway?: true
  gatewayUsage?: string
  requestTitle?: boolean
  manualCompact?: true
  schedule?: import('./schedule-tool.ts').ScheduleTool
  mcp?: { name: string; command: string; args: string[] }
  agent: RuntimeAgent
  directory: string
  nativeId?: string
  text: string
  images?: VisionImage[]
  model?: string
  permission?: string
  effort?: string
}
// Only Egri IDs cross the session boundary. The tool mapping and output reader stay in the turn.
export type NativeTask = Omit<ActiveWork, 'elapsedMs' | 'readable'> & {
  since: number
  call?: string
  read?: () => Promise<TaskTail | undefined>
}
export type StepUpdate = {
  nativeTimeout?: true
  // Some ACP servers send a short display block alongside the cumulative output.
  activityOutput?: string
  name?: string
  child?: boolean
  input?: unknown
  output?: unknown
  status?: ToolStep['status']
  durationMs?: unknown
  exitCode?: unknown
  approval?: string
  audit?: ToolStep['audit']
}
export type SteerInput = Pick<Prompt, 'text' | 'images'> & { id: string }
export type SteerResult = 'accepted' | 'rejected' | 'unknown'
export type Steer = (input: SteerInput, settle: (result: SteerResult) => void) => 'await-replay' | void
export type Output = {
  todos?(change: import('./todos.ts').TodoUpdate): void
  processStarted?(pid: number): void
  processExited?(): void
  pluginStatus?(status: Partial<PluginCapabilities>): void
  finalUsage?(values: TurnUsage): void
  commands?(names: string[]): void
  acpSteering?(supported: boolean): void
  reviewMetrics?(report: import('../../shared.ts').ReviewMetrics): void
  compact?(status: Omit<Compaction, 'elapsedMs'>): void
  // Only the root Claude adapter can signal a terminal, recoverable auto-compaction failure.
  recoverCompact?(): void
  // Activity without forwarding the underlying reasoning or incomplete tool arguments.
  activity?(): void
  background?(count: number, jobs?: NativeTask[]): void
  executing?(count: number, bashTimeoutMs?: number, shellsOnly?: boolean): void
  verifyWork?(check?: () => boolean | undefined): void
  phase?(phase: RunProgress['phase']): void
  permissionMode?(mode: string): void
  steering?(sender?: Steer | 'tool'): void
  native(id: string): void
  delta(key: string, text: string): void
  finish(key: string, text?: string): void
  tool(name: string): void
  step(id: string, patch: StepUpdate): void
  usage(values: TurnUsage): void
  ask(
    key: string,
    name: string,
    args: Frame,
    respond: (allow: boolean) => void,
    callId?: string,
    evidence?: Pick<ApprovalScope, 'child' | 'parent' | 'reason'>,
  ): void
  question?(
    key: string,
    tool: string,
    questions: AgentQuestion[],
    reply: (answers?: QuestionAnswer[]) => void,
    callId?: string,
  ): void
  withdraw(key: string): void
  close(): void
}
export type WarmSession = { id: string; steering?: boolean; image?: boolean }
export type Adapter = {
  args: string[]
  checkJobs?(): void
  start(warm?: WarmSession): void
  dispose?(): void
  reusable?(): WarmSession | undefined
  receive(frame: Frame): void
  // Some clients need the input pipe left open until the active prompt returns.
  interrupt(): 'await-prompt' | void
}
export type Channel = Output & {
  openCodeData?: string
  commandResult?(id: string, since: number): void
  watchCompact?(id: string, receive: (rejected: boolean, at: number) => void): void
  write(frame: Frame): void
  done(error?: string): void
}
export type Factory = (prompt: Prompt, channel: Channel) => Adapter

export function rpc(ch: Channel) {
  return {
    send(method: string, params: Frame, id?: number) {
      ch.write({ jsonrpc: '2.0', method, params, id })
    },
    reply(id: unknown, result: Frame) {
      ch.write({ jsonrpc: '2.0', id, result })
    },
    unsupported(id: unknown) {
      ch.write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Unsupported client request' } })
    },
  }
}
