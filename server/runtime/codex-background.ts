import { obj, rpc, str, type Channel, type Frame, type NativeTask } from './protocol.ts'
import { taskText } from './steps.ts'

// Pool reuse can deliver a late response from an earlier adapter.
let metadataRequest = 0

class Stream {
  job: NativeTask
  private bytes = 0
  private tail: Buffer = Buffer.alloc(0)
  constructor(kind: NativeTask['kind'], call: string) {
    this.job = {
      id: crypto.randomUUID(),
      call,
      kind,
      since: Date.now(),
      state: 'running',
      background: kind === '子任务',
      read: async () => ({
        bytes: this.bytes,
        truncated: this.bytes > this.tail.length,
        output: taskText(this.output),
      }),
    }
  }
  append(delta: string) {
    if (!delta) return
    const data = Buffer.from(delta)
    this.bytes += data.length
    this.tail = Buffer.from(Buffer.concat([this.tail, data.subarray(-8192)]).subarray(-8192))
  }
  get output() {
    return this.tail.toString()
  }
}

// Unified exec can yield to the model and finish after turn/completed. Only
// promote an outstanding command once the model resumes or ends the turn.
export class CodexJobs {
  private commands = new Map<string, Stream>()
  private children = new Map<string, Stream>()
  private pending = new Map<number, string>()
  private fallback?: NodeJS.Timeout
  private end?: () => void
  private ch: Channel
  constructor(ch: Channel) {
    this.ch = ch
  }

  private publish() {
    const jobs = [...this.commands.values(), ...this.children.values()]
      .map((s) => s.job)
      .filter((j) => j.background)
    this.ch.background?.(jobs.length, jobs)
    if (!jobs.length && !this.commands.size) this.end?.()
  }
  promote() {
    let changed = false
    for (const { job } of this.commands.values())
      if (!job.background) {
        job.background = true
        changed = true
      }
    if (changed) this.publish()
  }
  start(call: string) {
    if (!this.commands.has(call)) this.commands.set(call, new Stream('命令', call))
  }
  command(call: string) {
    return this.commands.get(call)
  }
  remove(call: string) {
    const entry = this.commands.get(call)
    if (!entry) return
    this.commands.delete(call)
    if (entry.job.background) this.publish()
  }

  // Follow only direct children created by this turn. Do not import the global
  // agent list, child prompts, tool arguments or reasoning into this session.
  collab(thread: string, item: Frame) {
    if (
      item.senderThreadId !== thread ||
      item.status !== 'completed' ||
      !Array.isArray(item.receiverThreadIds)
    )
      return
    for (const id of item.receiverThreadIds) {
      if (!id || typeof id !== 'string' || id === thread) continue
      const state = obj(obj(item.agentsStates)[id])
      const status = str(state.status)
      if (['completed', 'interrupted', 'errored', 'shutdown', 'notFound'].includes(status)) {
        this.finishChild(id, status, str(state.message))
      } else if (!this.children.has(id) && item.tool === 'spawnAgent') {
        const stream = new Stream('子任务', str(item.id))
        this.children.set(id, stream)
        this.ch.step(str(item.id), { name: 'Agent', status: 'running' })
        this.publish()
      }
    }
  }
  private finishChild(id: string, status: string, message?: string) {
    const stream = this.children.get(id)
    if (!stream) return
    this.ch.step(stream.job.call!, {
      name: 'Agent',
      output: message || stream.output,
      status:
        status === 'completed' || status === 'idle'
          ? 'completed'
          : status === 'interrupted' || status === 'shutdown'
            ? 'interrupted'
            : 'failed',
    })
    this.children.delete(id)
    this.publish()
  }
  child(method: string, p: Frame) {
    const id = str(p.threadId)
    const stream = this.children.get(id)
    if (!stream) return
    if (method === 'item/agentMessage/delta') stream.append(str(p.delta))
    if (method === 'turn/completed') this.finishChild(id, str(obj(p.turn).status))
    if (method === 'thread/status/changed') {
      const status = str(obj(p.status).type)
      if (status === 'idle' || status === 'systemError') this.finishChild(id, status)
    }
  }
  // Some app-server versions do not subscribe the parent to child events.
  // Ask for status only, never replay the child's transcript or launch a turn.
  private check() {
    for (const threadId of this.children.keys()) {
      if ([...this.pending.values()].includes(threadId)) continue
      const id = --metadataRequest
      this.pending.set(id, threadId)
      rpc(this.ch).send('thread/read', { threadId, includeTurns: false }, id)
    }
  }
  response(row: Frame, parent: string) {
    if (row.method || typeof row.id !== 'number' || row.id >= 0) return false
    const id = this.pending.get(row.id)
    this.pending.delete(row.id)
    if (id && this.children.has(id)) {
      const thread = obj(obj(row.result).thread)
      const status = str(obj(thread.status).type)
      if (
        thread.id === id &&
        thread.parentThreadId === parent &&
        ['idle', 'systemError', 'notLoaded'].includes(status)
      )
        this.finishChild(id, status)
    }
    return true
  }
  drain(error?: string) {
    if (!this.children.size && !this.commands.size) return this.ch.done(error)
    this.ch.steering?.()
    this.promote()
    this.ch.phase?.('background')
    this.end = () => this.ch.done(error)
    if (this.children.size) {
      this.check()
      this.fallback = setInterval(() => this.check(), 15000).unref()
    }
  }
  dispose() {
    clearInterval(this.fallback)
  }
}
