import { obj, rpc, str, type Channel, type Frame, type NativeTask } from './protocol.ts'
import { OutputTail } from './steps.ts'

// Pool reuse can deliver a late response from an earlier adapter.
let metadataRequest = 0

class Stream extends OutputTail {
  job: NativeTask
  constructor(kind: NativeTask['kind'], call: string) {
    super()
    this.job = {
      id: crypto.randomUUID(),
      call,
      kind,
      since: Date.now(),
      state: 'running',
      background: kind === '子任务',
      read: async () => this.preview(),
    }
  }
}

class Child extends Stream {
  turn = ''
  message = ''
  active = false
  commands = new Map<string, { command: string; cwd: string; key: string; request?: string }>()
}

// Unified exec can yield to the model and finish after turn/completed. Only
// promote an outstanding command once the model resumes or ends the turn.
export class CodexJobs {
  private commands = new Map<string, Stream>()
  private children = new Map<string, Child>()
  private sequence = 0
  private pending = new Map<number, { threadId: string; active: boolean }>()
  private fallback?: NodeJS.Timeout
  private end?: () => void
  private ch: Channel
  private promoted?: (id: string) => void
  constructor(ch: Channel, promoted?: (id: string) => void) {
    this.ch = ch
    this.promoted = promoted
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
        if (job.call) this.promoted?.(job.call)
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
        const stream = new Child('子任务', str(item.id))
        stream.job.title = '子任务 ' + ++this.sequence
        stream.job.state = status === 'pendingInit' ? 'pending' : 'running'
        this.children.set(id, stream)
        this.ch.step(str(item.id), { name: 'Agent', status: 'running' })
        this.publish()
      }
    }
  }
  private finishChild(id: string, status: string, message?: string) {
    const stream = this.children.get(id)
    if (!stream) return
    for (const command of stream.commands.values()) if (command.request) this.ch.withdraw(command.request)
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
  // Consent stays scoped to the exact command that was started in a known
  // direct child. An unrelated thread may not reuse this approval channel.
  approval(p: Frame, request: string) {
    const child = this.children.get(str(p.threadId))
    const entry = child?.commands.get(str(p.itemId))
    if (
      !child?.turn ||
      child.turn !== p.turnId ||
      !entry ||
      entry.request ||
      !entry.command ||
      entry.command !== p.command ||
      !entry.cwd ||
      entry.cwd !== p.cwd
    )
      return
    entry.request = request
    return { call: entry.key, parent: child.job.call }
  }
  child(method: string, p: Frame) {
    const id = str(p.threadId)
    const stream = this.children.get(id)
    if (!stream) return
    if (method === 'turn/started') stream.turn = str(obj(p.turn).id)
    if (
      method === 'turn/started' ||
      (method === 'thread/status/changed' && obj(p.status).type === 'active')
    )
      this.activate(stream)
    // A new thread emits idle before its first turn. Only a terminal turn
    // supplies the real result (including a possible error or interruption).
    if (method === 'thread/status/changed' && obj(p.status).type === 'systemError')
      this.finishChild(id, 'systemError')
    if (method === 'turn/completed' && (!stream.turn || obj(p.turn).id === stream.turn))
      this.finishChild(id, str(obj(p.turn).status))
    if (method === 'serverRequest/resolved') {
      for (const command of stream.commands.values())
        if (command.request === String(p.requestId)) this.ch.withdraw(command.request)
    }
    if (stream.turn && p.turnId !== stream.turn) return
    const item = obj(p.item)
    const key = str(item.id) || str(p.itemId)
    if (method === 'item/agentMessage/delta') {
      if (stream.message && stream.message !== key) stream.append('\n')
      stream.message = key
      if (str(p.delta).trim()) this.ch.activity?.()
      stream.append(str(p.delta))
    }
    if (method === 'item/completed' && item.type === 'agentMessage' && key !== stream.message) {
      stream.append((stream.output ? '\n' : '') + str(item.text))
      stream.message = key
    }
    if (item.type !== 'commandExecution' || !key) return
    if (method === 'item/started')
      stream.commands.set(key, { command: str(item.command), cwd: str(item.cwd), key: crypto.randomUUID() })
    if (method === 'item/completed') {
      const command = stream.commands.get(key)
      if (command?.request) {
        this.ch.withdraw(command.request)
        this.ch.step(command.key, {
          name: 'Bash',
          child: true,
          exitCode: item.exitCode,
          status:
            item.status === 'completed' && !item.exitCode
              ? 'completed'
              : item.status === 'declined'
                ? 'denied'
                : 'failed',
        })
      }
      stream.commands.delete(key)
    }
  }
  private activate(child: Child) {
    child.active = true
    if (child.job.state === 'pending') {
      child.job.state = 'running'
      this.publish()
    }
  }
  // Some app-server versions do not subscribe the parent to child events.
  // Ask for status only, never replay the child's transcript or launch a turn.
  private check() {
    for (const [threadId, child] of this.children) {
      if ([...this.pending.values()].some((query) => query.threadId === threadId)) continue
      const id = --metadataRequest
      this.pending.set(id, { threadId, active: child.active })
      rpc(this.ch).send('thread/read', { threadId, includeTurns: false }, id)
    }
  }
  response(row: Frame, parent: string) {
    if (row.method || typeof row.id !== 'number' || row.id >= 0) return false
    const query = this.pending.get(row.id)
    const id = query?.threadId
    this.pending.delete(row.id)
    if (id && this.children.has(id)) {
      const thread = obj(obj(row.result).thread)
      const status = str(obj(thread.status).type)
      if (thread.id !== id || thread.parentThreadId !== parent) return true
      const child = this.children.get(id)!
      if (status === 'active') this.activate(child)
      // Do not use a response sampled before the first active event to end a running child.
      if ((query.active && (status === 'idle' || status === 'notLoaded')) || status === 'systemError')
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
