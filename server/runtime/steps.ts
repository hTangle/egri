import { randomUUID } from 'node:crypto'
import type { ActiveWork, RemoteMessage, ToolStep } from '../../shared.ts'
import { obj, str } from './protocol.ts'
import type { NativeTask, StepUpdate } from './protocol.ts'

// Reject approval requests verbatim. Never let a reviewer approve a modified command.
export const credential =
  /(?:api[_-]?key|password|passwd|secret|token|authorization|cookie|private[_-]?key|credential)["']?\s*[:=]|\b(?:bearer|basic)\s+\S+|-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:sk-|gh[pousr]_|github_pat_|xox[bpa]-|AKIA)[\w-]{12,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|:\/\/[^/\s@]+:[^/\s@]+@|--(?:password|secret|token|api-key)\s+/i
const sensitivePath =
  /(?:^|[/\\\s"'=;|&()<>])(?:\.env(?:\.[\w.-]+)?|\.npmrc|\.netrc|id_rsa|id_ed25519|credentials(?:\.json)?|auth\.json|\.ssh|\.aws)(?:$|[/\\\s"';|&()<>])/i
const redacted = '[内容可能含凭据，已隐藏]'
const invalid = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g
// Hide output when the command itself asks the shell to reveal credentials.
const secretSource =
  /\$\{?[\w]*(?:TOKEN|PASSWORD|SECRET|API_?KEY|CREDENTIALS?)\b|\bprintenv\b|(?:^|[;&|]\s*)env(?:\s*$|\s*\|)/im
const protect = (s: string) => credential.test(s) || sensitivePath.test(s) || secretSource.test(s)
export function shareableApproval(tool: string, args: string) {
  return args.length <= 1800 && shareableText(tool, args)
}
export function shareableText(tool: string, args: string) {
  const content = tool + '\n' + args
  return (
    !/[\r\n]/.test(tool) &&
    !protect(content) &&
    !/[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/u.test(content) &&
    !/"(?:env|headers|signature|thinking|image|data_base64)"\s*:/i.test(args)
  )
}
function preview(value: unknown, limit: number) {
  if (value == null) return
  let text: string
  try {
    text =
      typeof value === 'string'
        ? value
        : JSON.stringify(
            value,
            (key, v) =>
              /^(thinking|reasoning|signature|prompt|systemPrompt|env|headers|image|data_base64)$/i.test(
                key,
              )
                ? undefined
                : v,
            2,
          )
  } catch {
    return '[无法显示嵌套内容]'
  }
  if (!text || text === '{}') return
  if (protect(text)) return redacted
  return text.slice(0, limit).replace(invalid, '') + (text.length > limit ? '\n… 已截断' : '')
}

export function taskCaption(value: unknown) {
  if (
    typeof value !== 'string' ||
    value.length > 256 ||
    /[\\/`\u0000-\u001f]|[;&|<>$]/.test(value) ||
    !shareableText('task', value)
  )
    return
  return value.trim().slice(0, 96) || undefined
}
export function taskText(value: string) {
  return preview(value, 8192) ?? ''
}

// A task retains a bounded tail of public output. Keep this off the session
// index, where titles, progress and opaque task handles are sufficient.
export class OutputTail {
  private bytes = 0
  private tail: Buffer = Buffer.alloc(0)
  append(delta: string) {
    if (!delta) return
    const data = Buffer.from(delta)
    this.bytes += data.length
    this.tail = Buffer.from(Buffer.concat([this.tail, data.subarray(-8192)]).subarray(-8192))
  }
  get output() {
    return this.tail.toString()
  }
  preview() {
    return { bytes: this.bytes, truncated: this.bytes > this.tail.length, output: taskText(this.output) }
  }
}

export function toolText(value: unknown) {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return
  return (
    value
      .map(obj)
      .flatMap((p) => {
        const block = p.type === 'content' ? obj(p.content) : p
        const audience = obj(block.annotations).audience
        if (Array.isArray(audience) && !audience.includes('user')) return []
        if (block.type === 'text') return [str(block.text)]
        if (p.type === 'diff')
          return [JSON.stringify({ path: p.path, oldText: p.oldText, newText: p.newText }, null, 2)]
        return []
      })
      .join('\n') || undefined
  )
}

// The map is per turn. Only a Egri UUID and bounded, sanitized previews leave this process.
export class Steps {
  private rows = new Map<string, RemoteMessage | string>()
  private captions = new Map<string, string>()
  private active = new Map<string, Omit<ActiveWork, 'elapsedMs'> & { since: number }>()
  liveWork(now: number, tasks: NativeTask[]): ActiveWork[] {
    const linked = new Set(tasks.map((t) => t.call))
    const jobs: ActiveWork[] = tasks.map(({ since, call, read, ...task }) => ({
      ...task,
      title:
        call && this.protectedCalls.has(call) ? undefined : (call && this.captions.get(call)) || task.title,
      ...(read && (!call || !this.protectedCalls.has(call)) ? { readable: true } : {}),
      elapsedMs: Math.max(0, now - since),
    }))
    for (const [key, { since, ...item }] of this.active)
      if (!linked.has(key)) jobs.push({ ...item, elapsedMs: Math.max(0, now - since) })
    return jobs
  }
  get hasOpenCommand() {
    return [...this.active.values()].some((job) => job.kind === '命令')
  }
  private protectedCalls = new Set<string>()
  private track(key: string, row: RemoteMessage, patch: StepUpdate) {
    const step = row.step!
    if (step.input === redacted || step.command === redacted) {
      this.protectedCalls.add(key)
      this.captions.delete(key)
    }
    if (step.child || step.status !== 'running') {
      this.active.delete(key)
      return
    }
    const shell = /^(bash|powershell|shell|execute)$/i.test(step.name)
    const agent = ['Task', 'Agent', 'subagent'].includes(step.name)
    if (!shell && !agent) return
    // Do not promote raw commands, paths, full prompts or notification bodies to the session list.
    const description = taskCaption(obj(patch.input).description)
    if (description && !this.protectedCalls.has(key)) this.captions.set(key, description)
    if (this.active.has(key)) return
    this.active.set(key, {
      id: row.id,
      since: row.time,
      background: false,
      kind: shell ? '命令' : '子任务',
      title: this.captions.get(key),
    })
  }
  private reload?: (id: string) => RemoteMessage
  constructor(reload?: (id: string) => RemoteMessage) {
    this.reload = reload
  }
  // Once saved, completed steps keep only their row ID. Late results and
  // approval updates still merge into the exact same persisted step.
  private row(key: string) {
    const row = this.rows.get(key)
    if (typeof row !== 'string') return row
    const prior = this.reload!(row)
    this.rows.set(key, prior)
    return prior
  }
  get(key: string) {
    return this.row(key)?.step
  }
  get size() {
    return this.rows.size
  }
  get settled() {
    for (const row of this.rows.values()) {
      if (typeof row !== 'string' && row.step?.status !== 'completed' && row.step?.status !== 'failed')
        return false
    }
    return true
  }
  update(key: string, patch: StepUpdate, time = Date.now()) {
    if (!key || key.length > 512) return
    const prev = this.row(key)
    if (!prev && !patch.name) return
    const name = prev?.step?.name || preview(patch.name, 120) || '工具'
    const step: ToolStep = {
      name,
      status: 'running',
      ...prev?.step,
      revision: (prev?.step?.revision ?? 0) + 1,
    }
    if (patch.child) step.child = true
    if (patch.nativeTimeout) step.nativeTimeout = true
    if (patch.input != null && step.input !== redacted) {
      const input = preview(patch.input, 6000)
      if (input) step.input = input
      const cmd = str(obj(patch.input).command)
      if (cmd) step.command = preview(cmd, 6000)
    }
    if (patch.output != null) step.output = preview(patch.output, 12000) || step.output
    if (step.input === redacted || step.command === redacted || name === redacted) {
      step.input = redacted
      delete step.command
      if (step.output) step.output = redacted
    }
    if (patch.approval) step.approval = patch.approval
    if (patch.audit) step.audit = patch.audit
    if (patch.status && step.status !== 'denied') step.status = patch.status
    if (typeof patch.exitCode === 'number' && Number.isSafeInteger(patch.exitCode))
      step.exitCode = patch.exitCode
    if (typeof patch.durationMs === 'number' && Number.isFinite(patch.durationMs) && patch.durationMs >= 0)
      step.durationMs = Math.round(patch.durationMs)
    if (
      !['running', 'unknown'].includes(step.status) &&
      step.durationMs === undefined &&
      prev &&
      time >= prev.time
    )
      step.durationMs = time - prev.time
    const row: RemoteMessage = {
      id: prev?.id ?? randomUUID(),
      time: prev?.time ?? time,
      role: 'tool',
      text: name + (step.approval ? ' · ' + step.approval : ''),
      step,
    }
    this.track(key, row, patch)
    this.rows.set(key, this.reload && ['completed', 'failed'].includes(step.status) ? row.id : row)
    return row
  }
  values() {
    return [...this.rows.keys()].map((key) => this.row(key)!)
  }
  finish(interrupted: boolean) {
    const changed: RemoteMessage[] = []
    for (const [key, row] of this.rows) {
      if (typeof row !== 'string' && row.step?.status === 'running')
        changed.push(this.update(key, { status: interrupted ? 'interrupted' : 'unknown' })!)
    }
    return changed
  }
}
