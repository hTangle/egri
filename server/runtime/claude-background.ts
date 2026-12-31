import { obj, str, type Channel, type Frame, type NativeTask } from './protocol.ts'
import { OutputTail, taskCaption, taskText } from './steps.ts'
import type { ActiveWork, TaskTail } from '../../shared.ts'

type Live = {
  run: string
  parent?: string
  job: NativeTask
  text?: OutputTail
}
function kind(type: unknown): ActiveWork['kind'] {
  switch (type) {
    case 'local_agent':
      return '子任务'
    case 'local_bash':
    case 'local_shell':
      return '命令'
    case 'local_monitor':
    case 'monitor':
      return '监控'
    case 'local_workflow':
      return '工作流'
    case 'mcp_task':
      return 'MCP 工具'
    default:
      return '任务'
  }
}
const count = (n: unknown) => (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined)

// Snapshot membership is authoritative. A later task_started supplies the tool
// link missing from the snapshot. Keep all native IDs and output in this process.
export class BackgroundTasks {
  private live = new Map<string, Live>()
  private last = new Map<string, string>()
  private snapshot = false
  private foreground = new Map<string, Frame>()
  private step = new Map<string, string>()
  private ch: Channel
  private reading = new Map<
    string,
    { id: string; finish: (tail?: TaskTail) => void; result: Promise<TaskTail | undefined> }
  >()
  constructor(ch: Channel) {
    this.ch = ch
  }
  get size() {
    return this.live.size
  }
  answer(call: string, text: string) {
    if (!call || !text) return
    for (const { job, text: buffer } of this.live.values()) {
      if (job.call !== call || !buffer) continue
      buffer.append((buffer.output ? '\n' : '') + text)
      return
    }
  }
  private read(id: string, entry: Live) {
    if (this.live.get(id) !== entry) return Promise.resolve(undefined)
    for (const pending of this.reading.values()) if (pending.id === id) return pending.result
    const key = crypto.randomUUID()
    let resolve!: (tail?: TaskTail) => void
    const promise = new Promise<TaskTail | undefined>((done) => {
      resolve = done
    })
    const finish = (value?: TaskTail) => {
      clearTimeout(timer)
      this.reading.delete(key)
      resolve(value)
    }
    const timer = setTimeout(finish, 5000).unref()
    this.reading.set(key, { id, finish, result: promise })
    this.ch.write({
      type: 'control_request',
      request_id: key,
      request: { subtype: 'get_task_output', task_id: id },
    })
    return promise
  }
  response(row: Frame) {
    const response = obj(row.response)
    const pending = this.reading.get(str(response.request_id))
    if (!pending) return false
    const data = obj(response.response)
    const bytes = count(data.total_bytes)
    if (
      response.subtype === 'success' &&
      (data.task_id === undefined || data.task_id === pending.id) &&
      typeof data.output === 'string' &&
      bytes !== undefined &&
      typeof data.truncated === 'boolean'
    ) {
      pending.finish({ output: taskText(data.output), bytes, truncated: data.truncated })
    } else pending.finish()
    return true
  }
  private start(task: Frame) {
    const id = str(task.task_id)
    const run = str(task.run_id)
    if (!id || id.length > 512) return
    let entry = this.live.get(id)
    if (!this.snapshot && !entry && run && this.last.get(id) === run) return
    if (entry?.run && run && entry.run !== run) {
      this.end(id, 'unknown')
      entry = undefined
    }
    if (!entry) {
      const key = crypto.randomUUID()
      this.step.set(id, key)
      entry = {
        run,
        job: { id: key, since: Date.now(), background: true, kind: kind(task.task_type), state: 'running' },
      }
      this.live.set(id, entry)
      this.ch.step('background:' + key, {
        name: task.task_type === 'local_agent' ? '后台子任务' : '后台任务',
      })
    }
    if (run) entry.run = run
    this.last.set(id, entry.run)
    const job = entry.job
    if (task.task_type) job.kind = kind(task.task_type)
    if (task.tool_use_id) job.call = str(task.tool_use_id)
    if (task.description !== undefined) job.title = taskCaption(task.description)
    if (task.parent_task_id !== undefined || !task.subtype) entry.parent = str(task.parent_task_id)
    if (job.kind === '子任务' && !entry.text) {
      const text = (entry.text = new OutputTail())
      job.read = async () => (this.live.get(id) === entry ? text.preview() : undefined)
    }
    if (job.kind === '命令' || job.kind === '监控') job.read ??= () => this.read(id, entry)
  }
  private end(id: string, status: 'completed' | 'failed' | 'interrupted' | 'unknown') {
    const key = this.step.get(id)
    if (key)
      this.ch.step('background:' + key, { status, output: this.live.get(id)?.text?.preview().output })
    this.live.delete(id)
    for (const pending of this.reading.values()) if (pending.id === id) pending.finish()
    if (status !== 'unknown') this.step.delete(id)
  }
  receive(row: Frame) {
    const before = this.size
    if (row.subtype === 'background_tasks_changed' && Array.isArray(row.tasks)) {
      const tasks = row.tasks.map(obj)
      if (tasks.some((t) => !str(t.task_id) || str(t.task_id).length > 512)) return
      this.snapshot = true
      this.foreground.clear()
      const ids = new Set(tasks.map((t) => str(t.task_id)))
      for (const id of this.live.keys()) if (!ids.has(id)) this.end(id, 'unknown')
      for (const task of tasks) this.start(task)
    } else {
      const id = str(row.task_id)
      const run = str(row.run_id)
      if (!id || id.length > 512) return
      const previous = this.last.get(id)
      if (previous && run && run !== previous && (this.snapshot || row.subtype !== 'task_started')) return
      if (row.subtype === 'task_notification') {
        this.foreground.delete(id)
        if (run) this.last.set(id, run)
        this.end(
          id,
          row.status === 'completed' || row.status === undefined
            ? 'completed'
            : row.status === 'failed'
              ? 'failed'
              : row.status === 'stopped'
                ? 'interrupted'
                : 'unknown',
        )
      } else if (row.subtype === 'task_updated') {
        const patch = obj(row.patch)
        if (!this.snapshot && patch.is_backgrounded === true && !this.live.has(id)) {
          this.start({ ...this.foreground.get(id), ...row })
          this.foreground.delete(id)
        }
        const job = this.live.get(id)?.job
        if (!job) return
        if (patch.description !== undefined) job.title = taskCaption(patch.description)
        if (patch.status === 'running' || patch.status === 'paused' || patch.status === 'pending')
          job.state = patch.status
        // On newer CLIs the terminal patch can precede the notification and
        // snapshot. Do not release a live task on an intermediate patch.
        if (!this.snapshot) {
          if (patch.status === 'completed' || patch.status === 'failed') this.end(id, patch.status)
          else if (patch.status === 'killed') this.end(id, 'interrupted')
          else if (patch.is_backgrounded === false) this.end(id, 'unknown')
        }
      } else if (row.subtype === 'task_started' || row.subtype === 'task_progress') {
        if (!this.snapshot) {
          if (row.is_backgrounded === false)
            this.foreground.set(id, {
              task_type: row.task_type,
              tool_use_id: row.tool_use_id,
              description: taskCaption(row.description),
              parent_task_id: row.parent_task_id,
            })
          if (row.is_backgrounded === true) this.foreground.delete(id)
          if (!this.foreground.has(id)) this.start(row)
        } else if (this.live.has(id) && row.subtype === 'task_started') this.start(row)
        const job = this.live.get(id)?.job
        if (!job) return
        const usage = obj(row.usage)
        const tools = count(usage.tool_uses)
        const tokens = count(usage.total_tokens)
        const ms = count(usage.duration_ms)
        if (tools !== undefined && tools > (job.tools ?? 0)) this.ch.activity?.()
        if (tools !== undefined) job.tools = tools
        if (tokens !== undefined) job.tokens = tokens
        if (ms !== undefined) job.since = Math.min(job.since, Date.now() - ms)
      }
    }
    if (this.size || before) {
      const jobs = Array.from(this.live.values(), ({ job, parent }) => ({
        ...job,
        parent: parent ? this.live.get(parent)?.job.id : undefined,
      }))
      this.ch.background?.(jobs.length, jobs)
    }
  }
}
