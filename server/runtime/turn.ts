import { timeoutDefaults, type TimeoutSettings } from '../../timeouts.ts'
import { approvalSummary, type ApprovalScope } from '../../shared.ts'
import { hash } from '../store.ts'
import { executionDeadline } from '../execution-deadline.ts'
import type { ApprovalJournal, Decision } from './approval-audit.ts'
import { randomUUID } from 'node:crypto'
import { Steering } from './steering.ts'
import { Steps, credential } from './steps.ts'
import type {
  Compaction,
  RemoteApproval,
  RemoteMessage,
  RunProgress,
  TurnUsage,
  QuestionAnswer,
} from '../../shared.ts'
import { validateAnswers } from './questions.ts'
import { ensure } from '../hub.ts'
import type { NativeTask, Output } from './protocol.ts'

type Pending = {
  until: number
  view: RemoteApproval
  callId?: string
  respond: (allow: boolean) => void
  timer: ReturnType<typeof setTimeout>
}
type Draft = { row: RemoteMessage; timer?: ReturnType<typeof setTimeout>; sent: number }
type Question = { view: RemoteApproval; reply: (answers?: QuestionAnswer[]) => void; callId?: string }
const maxText = 300000
type Sink = {
  attention?(): void
  timeouts?: TimeoutSettings
  compactModel?: string
  stopOnDenial?: boolean
  journal?: ReturnType<ApprovalJournal['forTurn']>
  approvalScope?: ApprovalScope
  approvalHint?: string
  native(id: string): void
  event(message?: RemoteMessage): void
  save(message: RemoteMessage): void
  loadStep?(id: string): RemoteMessage
  decision?(request: string, result: 'allowed' | 'rejected' | 'expired' | 'answered' | 'skipped'): void
}

export function message(role: RemoteMessage['role'], text: string): RemoteMessage {
  return { id: randomUUID(), time: Date.now(), role, text }
}

export class Turn {
  controller = new AbortController()
  steering = new Steering()
  private steps: Steps
  private started = Date.now()
  private lastProgress = this.started
  private lastPulse = this.started
  private fingerprints = new Map<string, string>()
  private verifyWork?: () => boolean | undefined
  private shellsOnly = false
  private advance() {
    this.lastProgress = Date.now()
    this.deadline?.progress()
  }
  private background = 0
  private jobs: NativeTask[] = []
  async taskTail(id: string) {
    const job = this.jobs.find((j) => j.id === id)
    ensure(
      !this.stopped && job?.read && this.workNow.jobs.some((j) => j.id === id && j.readable),
      '后台任务已结束或不支持查看输出',
      409,
    )
    const result = await job.read()
    ensure(!this.stopped && this.workNow.jobs.some((j) => j.id === id && j.readable), '后台任务已结束', 409)
    ensure(result, '未能从当前 Agent 读取输出，请稍后重试', 502)
    return result
  }
  private executing = 0
  private bashTimeoutMs?: number
  private syncIdle() {
    this.deadline?.pauseIdle(
      this.pending.size > 0 ||
        this.questions.size > 0 ||
        this.background > 0 ||
        (this.executing > 0 && (!this.shellsOnly || !this.verifyWork)),
    )
  }
  private phase: RunProgress['phase'] = 'starting'
  reportedPermission?: string
  private compactStarted?: number
  private compactStatus?: Compaction
  private deadline?: ReturnType<typeof executionDeadline>
  reviewMetrics?: import('../../shared.ts').ReviewMetrics
  usage?: TurnUsage
  private drafts = new Map<string, Draft>()
  private pending = new Map<string, Pending>()
  private questions = new Map<string, Question>()
  private sink: Sink
  private closed = false
  private timeout: number
  warning?: { at: number; expires: number }
  timedOut = false
  failure?: string
  unanswered = false
  denied = false
  stoppedByDenial = false
  constructor(sink: Sink, timeout = (sink.timeouts ?? timeoutDefaults).approvalMinutes * 60000) {
    this.sink = sink
    this.steps = new Steps(sink.loadStep)
    this.timeout = timeout
  }
  get approvals() {
    return [...this.pending.values(), ...this.questions.values()].map((p) => p.view)
  }
  get live() {
    return [...this.drafts.values()].map((d) => d.row)
  }
  get remaining() {
    return this.executing && !this.warning ? undefined : this.deadline?.remaining()
  }
  private waitingFor(): RunProgress['phase'] | 'approval' | 'answer' | 'verify' {
    if (this.pending.size) return 'approval'
    if (this.questions.size) return 'answer'
    if (this.executing) return this.warning ? 'verify' : 'tool'
    if (this.background && ['background', 'starting', 'waiting'].includes(this.phase)) return 'background'
    return this.phase === 'starting' && this.steps.size ? 'waiting' : this.phase
  }
  get workNow() {
    const now = Date.now()
    const waitingFor = this.waitingFor()
    return {
      elapsedMs: Math.max(0, now - this.started),
      sinceProgressMs: Math.max(0, now - this.lastProgress),
      waitingFor,
      jobs: this.steps.liveWork(now, this.jobs),
    }
  }
  get progress(): RunProgress {
    return {
      ...(this.executing ? { executing: this.executing } : {}),
      ...(this.executing && this.warning ? { unconfirmed: true } : {}),
      ...(this.bashTimeoutMs ? { bashTimeoutMs: this.bashTimeoutMs } : {}),
      ...(this.background ? { background: this.background } : {}),
      phase: this.executing ? 'tool' : this.phase,
      elapsedMs: Date.now() - this.started,
      steps: this.steps.size,
    }
  }
  get compaction() {
    if (!this.compactStatus || this.compactStarted === undefined) return this.compactStatus
    return { ...this.compactStatus, elapsedMs: Math.max(0, Date.now() - this.compactStarted) }
  }
  markResumed() {
    const recovery = this.compactStatus?.recovery
    if (!this.compactStatus || !recovery || recovery.resumed || this.stopped) return
    this.compactStatus = { ...this.compactStatus, recovery: { ...recovery, resumed: true } }
    this.sink.event()
  }
  get stopped() {
    return this.closed || this.controller.signal.aborted
  }
  get canRecover() {
    return (
      !this.stopped &&
      !this.background &&
      !this.executing &&
      !this.denied &&
      !this.pending.size &&
      !this.questions.size &&
      !this.steering.busy &&
      !this.drafts.size &&
      this.steps.settled
    )
  }
  startDeadline() {
    if (this.stopped || this.deadline) return
    const settings = this.sink.timeouts ?? timeoutDefaults
    this.deadline = executionDeadline(
      'interactive',
      () => {
        this.timedOut = true
        this.abort('Egri 无进展超时，连续 ' + settings.codingIdleMinutes + ' 分钟未收到新的执行进展。')
      },
      undefined,
      settings,
      (warning) => {
        this.warning = warning
        this.sink.attention?.()
        this.sink.event()
      },
      () => {
        const child = this.verifyWork?.()
        // Some ACP clients omit in_progress. Require both an open command
        // and a new live descendant before protecting such a step.
        return (
          this.background > 0 ||
          (this.executing > 0 && (!this.shellsOnly || child !== false)) ||
          (child === true && this.steps.hasOpenCommand)
        )
      },
    )
    this.syncIdle()
  }
  private update(key: string, text: string) {
    if (this.stopped || !text) return
    let draft = this.drafts.get(key)
    if (!draft) {
      draft = { row: { ...message('agent', ''), live: true }, sent: -Infinity }
      this.drafts.set(key, draft)
    }
    if (draft.row.text.length + text.length > maxText) return this.abort('单条输出过长，已中断')
    if (text.trim()) this.output.activity?.()
    draft.row = { ...draft.row, text: draft.row.text + text }
    if (draft.timer) return
    const emit = () => {
      draft.timer = undefined
      draft.sent = Date.now()
      if (!this.stopped) this.sink.event(draft.row)
    }
    const delay = draft.sent + 65 - Date.now()
    if (delay <= 0) emit()
    else draft.timer = setTimeout(emit, delay)
  }
  private finish(key: string, text?: string) {
    const draft = this.drafts.get(key)
    clearTimeout(draft?.timer)
    this.drafts.delete(key)
    const final = text || draft?.row.text
    if (this.stopped || !final) return
    if (final.length > maxText) return this.abort('单条输出过长，已中断')
    if (final.trim()) this.advance()
    const row = draft?.row ?? message('agent', final)
    this.sink.save({ id: row.id, role: 'agent', time: row.time, text: final })
  }
  output: Output = {
    close: () => this.close(),
    verifyWork: (check) => {
      this.verifyWork = check
      this.syncIdle()
    },
    activity: () => {
      if (this.stopped) return
      this.advance()
      if (this.lastProgress - this.lastPulse >= 5000) {
        this.lastPulse = this.lastProgress
        this.sink.event()
      }
    },
    compact: (status) => {
      if (this.stopped) return
      this.compactStarted ??= Date.now()
      this.compactStatus = {
        ...status,
        ...(!status.model && this.sink.compactModel ? { model: this.sink.compactModel } : {}),
        elapsedMs: Math.max(0, Date.now() - this.compactStarted),
      }
      if (status.state === 'completed') this.advance()
      if (status.state !== 'running') this.compactStarted = undefined
      this.sink.event()
    },
    // Status reports never count as output or extend the inactivity deadline.
    permissionMode: (mode) => {
      if (this.stopped || this.reportedPermission === mode) return
      this.reportedPermission = mode
      this.sink.event()
    },
    background: (count, jobs) => {
      if (this.stopped || (this.background === count && !jobs)) return
      if (count !== this.background) this.advance()
      this.jobs = jobs ?? []
      this.background = count
      this.syncIdle()
      this.sink.event()
    },
    executing: (count, bashTimeoutMs, shellsOnly = false) => {
      if (
        this.stopped ||
        (this.executing === count && this.bashTimeoutMs === bashTimeoutMs && this.shellsOnly === shellsOnly)
      )
        return
      this.advance()
      this.shellsOnly = shellsOnly
      this.bashTimeoutMs = bashTimeoutMs
      this.executing = count
      this.syncIdle()
      this.sink.event()
    },
    phase: (phase) => {
      if (this.stopped || this.phase === phase) return
      this.phase = phase
      this.sink.event()
    },
    steering: (sender) => {
      if (this.stopped) return
      const before = this.steering.mode
      this.steering.enable(sender)
      if (before !== this.steering.mode) this.sink.event()
    },
    native: (id) => {
      if (!this.stopped) this.sink.native(id)
    },
    delta: (key, text) => this.update(key, text),
    finish: (key, text) => this.finish(key, text),
    tool: (name) => {
      if (!this.stopped && name) {
        this.advance()
        this.sink.save(message('tool', credential.test(name) ? '工具' : name.slice(0, 150)))
      }
    },
    step: (key, patch) => {
      if (this.stopped) return
      const before = this.steps.get(key)
      const row = this.steps.update(key, patch)
      if (!row?.step) return
      const step = row.step
      // Compare cumulative native output before truncation or redaction. Keep
      // only a turn-local digest, never the original or a persisted fingerprint.
      let changed = false
      const source = patch.activityOutput ?? patch.output
      if (source != null && step.status === 'running') {
        try {
          const raw = typeof source === 'string' ? source : JSON.stringify(source)
          if (raw?.trim()) {
            const digest = hash(raw)
            changed = digest !== this.fingerprints.get(key)
            this.fingerprints.set(key, digest)
          }
        } catch {
          /* Steps already provides a bounded fallback for invalid JSON. */
        }
      }
      if (step.status !== 'running') this.fingerprints.delete(key)
      if (
        changed ||
        !before ||
        step.status !== before.status ||
        step.input !== before.input ||
        step.output !== before.output ||
        step.approval !== before.approval ||
        step.exitCode !== before.exitCode
      )
        this.advance()
      this.sink.save(row)
    },
    reviewMetrics: (report) => {
      this.reviewMetrics = report
    },
    // A plugin can settle its per-turn meter only after the CLI exits, including on abort.
    finalUsage: (usage) => {
      this.usage = { ...this.usage, ...usage, elapsedMs: Date.now() - this.started }
    },
    usage: (usage) => {
      if (this.stopped || !Object.values(usage).some((v) => v !== undefined)) return
      this.usage = { ...this.usage, ...usage, elapsedMs: Date.now() - this.started }
      this.sink.event()
    },
    question: (key, tool, questions, reply, callId) => {
      if (this.stopped) return
      if (!key || this.pending.has(key) || this.questions.has(key))
        return this.abort('提问请求 ID 无效或重复，已中断')
      const view = { id: randomUUID(), tool, questions, interactive: true, args: '' }
      this.questions.set(key, { view, reply, callId })
      this.syncIdle()
      this.sink.event()
    },
    ask: (key, tool, input, respond, callId, evidence) => {
      if (this.stopped) return
      if (!key || this.pending.has(key) || this.questions.has(key))
        return this.abort('审批请求 ID 无效或重复，已中断')
      const args = JSON.stringify(input, null, 2)
      if (credential.test(args) || credential.test(tool)) {
        if (callId)
          this.output.step(callId, { name: '工具', status: 'denied', approval: '请求中可能含凭据，已拒绝' })
        else this.sink.save(message('tool', '请求中可能含凭据，已拒绝'))
        this.denied = true
        return respond(false)
      }
      if (args.length > 32000 || !tool || tool.length > 150) {
        if (callId)
          this.output.step(callId, { name: '工具', status: 'denied', approval: '请求无法完整显示，已拒绝' })
        else this.sink.save(message('tool', '请求无法完整显示，已拒绝'))
        this.denied = true
        return respond(false)
      }
      const scope: ApprovalScope | undefined = this.sink.approvalScope && {
        ...this.sink.approvalScope,
        reported: this.reportedPermission,
        call: callId ? hash(callId).slice(0, 12) : undefined,
        child: evidence?.child || (callId ? this.steps.get(callId)?.child : undefined),
        parent: evidence?.parent ? hash(evidence.parent).slice(0, 12) : undefined,
        reason: tool === 'ExitPlanMode' ? 'plan' : evidence?.reason,
      }
      const hint = [
        scope && approvalSummary(scope),
        this.sink.approvalHint,
        this.sink.timeouts &&
          '本次审批有效期 ' + this.sink.timeouts.approvalMinutes + ' 分钟，逾期自动拒绝。',
        tool === 'ExitPlanMode' &&
          '批准后 Claude 将退出计划模式并继续执行，后续权限以 Claude 实际返回为准。',
      ]
        .filter(Boolean)
        .join(' ')
      const view = {
        id: randomUUID(),
        tool,
        args,
        interactive: false,
        ...(scope ? { scope } : {}),
        ...(hint ? { hint } : {}),
      }
      try {
        this.sink.journal?.open(view)
      } catch {
        return this.abort('无法保存审批请求，已停止执行')
      }
      const timer = setTimeout(() => this.decide(view.id, false, { source: 'timeout' }), this.timeout)
      this.pending.set(key, { view, respond, timer, callId, until: Date.now() + this.timeout })
      this.syncIdle()
      this.sink.event()
    },
    withdraw: (key) => {
      if (this.questions.delete(key)) {
        this.syncIdle()
        this.sink.event()
      }
      const p = this.pending.get(key)
      if (p) {
        clearTimeout(p.timer)
        this.pending.delete(key)
        this.syncIdle()
        this.closedRequest(p, 'withdrawn')
        this.sink.event()
      }
    },
  }

  answer(id: string, answers: QuestionAnswer[] | null) {
    const match = [...this.questions].find(([, q]) => q.view.id === id)
    ensure(match && !this.stopped, '提问已失效或已回答', 409)
    const [key, q] = match
    if (answers) validateAnswers(q.view.questions!, answers)
    this.questions.delete(key)
    this.syncIdle()
    this.sink.decision?.(id, answers ? 'answered' : 'skipped')
    this.advance()
    this.output.step(q.callId || id, {
      name: q.view.tool,
      input: q.view.questions,
      status: 'completed',
      approval: answers ? '已回答' : '已跳过',
    })
    q.reply(answers ?? undefined)
    this.sink.event()
  }

  private closedRequest(p: Pending, source: 'withdrawn' | 'stopped') {
    try {
      this.sink.journal?.settle(p.view.id, { source }, 'closed')
    } catch {
      console.warn('审批关闭记录未能保存，授权已失效')
    }
  }
  decide(id: string, allow: boolean, via: Decision = { source: 'web' }) {
    const match = [...this.pending].find(([, p]) => p.view.id === id)
    ensure(match && !this.stopped, '审批已失效或已处理', 409)
    const [key, p] = match
    this.pending.delete(key)
    this.syncIdle()
    clearTimeout(p.timer)
    const expired = via.source === 'timeout' || Date.now() >= p.until
    if (expired) allow = false
    const result = expired ? 'expired' : allow ? 'allowed' : 'rejected'
    let audit
    try {
      audit = this.sink.journal?.settle(id, expired ? { source: 'timeout' } : via, result)
    } catch {
      this.abort('审批决定未能保存，已停止执行')
      ensure(via.source === 'timeout', '无法记录审批，已停止执行', 503)
      return
    }
    this.sink.decision?.(id, result)
    const approval = expired ? '审批超时，已拒绝' : allow ? '已允许一次' : '已拒绝'
    this.output.step(p.callId || id, {
      name: p.view.tool,
      child: p.view.scope?.child,
      input: expired ? undefined : JSON.parse(p.view.args),
      status: allow ? (p.callId ? 'running' : 'unknown') : 'denied',
      approval,
      audit,
    })
    if (!allow) {
      this.denied = true
      // Stop before the CLI can retry a rejected operation through another tool.
      if (this.sink.stopOnDenial) {
        this.stoppedByDenial = true
        const task = this.sink.approvalScope?.piGuard
          ? '本轮 Pi 任务'
          : this.sink.approvalScope?.entry === 'device'
            ? '跨设备任务'
            : this.sink.approvalScope?.entry === 'web'
              ? '网页开发任务'
              : '私聊派发任务'
        this.abort((expired ? '审批超时，已停止' : '工具请求被拒绝，已停止') + task)
      }
    }
    p.respond(allow)
    this.sink.event()
    ensure(!expired || via.source === 'timeout', '审批已超时', 409)
  }
  abort(reason = '任务已中断') {
    if (this.stopped) return
    this.failure = reason
    this.controller.abort()
    this.close()
    this.sink.event()
  }
  close() {
    if (this.closed) return
    if (this.compactStarted !== undefined) {
      const current = this.compaction!
      this.compactStatus = {
        ...current,
        state: this.controller.signal.aborted ? 'interrupted' : 'unknown',
        reason: current.reason ?? '未收到压缩结果',
      }
      this.compactStarted = undefined
    }
    if (this.pending.size || this.questions.size) this.unanswered = true
    this.closed = true
    this.jobs = []
    this.fingerprints.clear()
    this.verifyWork = undefined
    this.deadline?.stop()
    this.steering.enable(undefined)
    if (this.usage) this.usage.elapsedMs = Date.now() - this.started
    for (const row of this.steps.finish(this.controller.signal.aborted)) this.sink.save(row)
    const changed = this.pending.size > 0 || this.drafts.size > 0 || this.questions.size > 0
    this.questions.clear()
    for (const draft of this.drafts.values()) clearTimeout(draft.timer)
    this.drafts.clear()
    for (const p of this.pending.values()) {
      clearTimeout(p.timer)
      this.closedRequest(p, 'stopped')
    }
    this.pending.clear()
    if (changed) this.sink.event()
  }
}
