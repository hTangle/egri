import { ensure } from '../hub.ts'
import type { Channel, Frame, Steer, SteerInput, SteerResult } from './protocol.ts'
import { obj, rpc } from './protocol.ts'

type Pending = {
  id: string
  prepare: () => SteerInput
  settle: (result: SteerResult | 'unused') => void
  sent?: boolean
  timer?: NodeJS.Timeout
}

// One in-flight instruction per process. A tool-bound adapter may defer the write.
// Never wait on an HTTP request, which would also block the user's approval buttons.
export class Steering {
  private sender?: Steer | 'tool'
  private pending?: Pending
  get busy() {
    return !!this.pending
  }
  get mode(): 'tool' | 'ready' | undefined {
    return this.sender === 'tool' ? 'tool' : this.sender ? 'ready' : undefined
  }
  enable(sender?: Steer | 'tool') {
    this.sender = sender
    if (!sender) {
      const p = this.pending
      if (p) this.finish(p, p.sent ? 'unknown' : 'unused')
    } else this.flush()
  }
  begin(id: string, prepare: Pending['prepare'], settle: Pending['settle']) {
    ensure(this.sender && !this.pending, '本轮暂时无法接收新指令', 409)
    this.pending = { id, prepare, settle }
    this.flush()
  }
  cancelWaiting(id: string) {
    if (this.pending?.id === id && !this.pending.sent) this.pending = undefined
  }
  private flush() {
    const p = this.pending
    const send = this.sender
    if (!p || p.sent || typeof send !== 'function') return
    try {
      const input = p.prepare()
      p.sent = true
      const timing = send(input, (result) => this.finish(p, result))
      // Claude replays the user UUID when it consumes the instruction. A tool
      // or the current generation may run longer than the RPC response timer.
      if (timing !== 'await-replay' && this.pending === p) {
        p.timer = setTimeout(() => this.finish(p, 'unknown'), 30000)
        p.timer.unref()
      }
    } catch {
      this.finish(p, p.sent ? 'unknown' : 'rejected')
    }
  }
  private finish(p: Pending, result: SteerResult | 'unused') {
    if (p !== this.pending) return
    clearTimeout(p.timer)
    this.pending = undefined
    p.settle(result)
  }
}

// Reserve client request ids outside the startup/control sequence. A late error
// for a steer must never be mistaken for a fatal response to the original task.
export function steerRpc(ch: Channel) {
  let seq = 100
  let current: { id: number; reply: (r: Frame) => SteerResult; settle: Parameters<Steer>[1] } | undefined
  return {
    send(method: string, params: Frame, reply: (r: Frame) => SteerResult, settle: Parameters<Steer>[1]) {
      current = { id: ++seq, reply, settle }
      rpc(ch).send(method, params, seq)
    },
    receive(row: Frame) {
      if (row.method || typeof row.id !== 'number' || row.id <= 100 || row.id > seq) return false
      if (current?.id === row.id) {
        const pending = current
        current = undefined
        pending.settle(row.error ? 'rejected' : pending.reply(obj(row.result)))
      }
      return true
    },
  }
}
