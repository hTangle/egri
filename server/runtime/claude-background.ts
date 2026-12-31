import { obj, str, type Channel, type Frame } from './protocol.ts'

// Snapshots replace membership. Older CLIs only emit per-task events. Never
// publish the provider's ID, output path, prompt or notification body.
export class BackgroundTasks {
  private live = new Map<string, string>()
  private last = new Map<string, string>()
  private snapshot = false
  private foreground = new Set<string>()
  private step = new Map<string, string>()
  private tools = new Map<string, number>()
  private ch: Channel
  constructor(ch: Channel) {
    this.ch = ch
  }
  get size() {
    return this.live.size
  }
  private start(task: Frame) {
    const id = str(task.task_id)
    const run = str(task.run_id)
    if (!id || id.length > 512) return
    if (!this.snapshot && !this.live.has(id) && run && this.last.get(id) === run) return
    if (this.live.has(id)) {
      if (!run || this.live.get(id) === run) return
      if (!this.live.get(id)) {
        this.live.set(id, run)
        this.last.set(id, run)
        return
      }
      this.end(id, 'unknown')
    }
    this.live.set(id, run)
    this.last.set(id, run)
    const key = 'background:' + crypto.randomUUID()
    this.step.set(id, key)
    this.ch.step(key, {
      name: task.task_type === 'local_agent' ? '后台子任务' : '后台任务',
      background: { type: str(task.task_type), call: str(task.tool_use_id) },
    })
  }
  private end(id: string, status: 'completed' | 'failed' | 'interrupted' | 'unknown') {
    const key = this.step.get(id)
    if (key) this.ch.step(key, { status })
    this.live.delete(id)
    this.tools.delete(id)
    if (status !== 'unknown') this.step.delete(id)
  }
  receive(row: Frame) {
    const before = this.size
    if (row.subtype === 'background_tasks_changed' && Array.isArray(row.tasks)) {
      const tasks = row.tasks.map(obj)
      if (tasks.some((t) => !str(t.task_id))) return
      this.snapshot = true
      this.foreground.clear()
      const ids = new Set(tasks.map((t) => str(t.task_id)))
      for (const id of this.live.keys()) if (!ids.has(id)) this.end(id, 'unknown')
      for (const task of tasks) this.start(task)
    } else {
      const id = str(row.task_id)
      const run = str(row.run_id)
      if (!id) return
      // Run IDs are opaque. Only a new start or an authoritative snapshot can
      // replace a known run. A delayed completion must never close its successor.
      const previous = this.last.get(id)
      if (previous && run && run !== previous && row.subtype !== 'task_started') return
      if (row.subtype === 'task_notification') {
        this.foreground.delete(id)
        if (run) this.last.set(id, run)
        // Older task_notification events only signal the end of tracking.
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
        if (!this.snapshot && obj(row.patch).is_backgrounded === true) {
          this.foreground.delete(id)
          this.start(row)
        }
      } else if (row.subtype === 'task_started' || row.subtype === 'task_progress') {
        if (!this.snapshot) {
          if (row.is_backgrounded === false) this.foreground.add(id)
          if (row.is_backgrounded === true) this.foreground.delete(id)
          if (!this.foreground.has(id)) this.start(row)
        }
        const count = obj(row.usage).tool_uses
        if (this.live.has(id) && typeof count === 'number' && count > (this.tools.get(id) ?? 0)) {
          this.tools.set(id, count)
          this.ch.activity?.()
        }
      }
    }
    if (before !== this.size) this.ch.background?.(this.size)
  }
}
