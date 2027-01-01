import { readFileSync, readdirSync } from 'node:fs'
import { obj, str, type Frame, type Channel } from './protocol.ts'

// Only native adapters issue these transitions. A rendered step (including a
// permission request) is not evidence that a command has actually started.
export class Foreground {
  private calls = new Map<string, { shell: boolean; timeout?: number }>()
  private ended = new Set<string>()
  private ch: Pick<Channel, 'executing'>
  constructor(ch: Pick<Channel, 'executing'>) {
    this.ch = ch
  }
  private publish() {
    const only = this.calls.size === 1 ? this.calls.values().next().value : undefined
    this.ch.executing?.(
      this.calls.size,
      only?.timeout,
      this.calls.size > 0 && [...this.calls.values()].every((c) => c.shell),
    )
  }
  finished(id: string) {
    return this.ended.has(id)
  }
  start(id: string, shell = false, timeout?: unknown) {
    if (!id || id.length > 512 || this.ended.has(id) || this.calls.has(id)) return
    this.calls.set(id, {
      shell,
      timeout:
        typeof timeout === 'number' && Number.isSafeInteger(timeout) && timeout > 0 ? timeout : undefined,
    })
    this.publish()
  }
  end(id: string) {
    if (!id || id.length > 512) return
    this.ended.add(id)
    if (this.calls.delete(id)) this.publish()
  }
  clear() {
    if (!this.calls.size) return
    this.calls.clear()
    this.publish()
  }
}

// Linux exposes children per thread. Inspect only this lease's tree, never
// command lines or environment variables. Missing procfs means "unknown".
function children(pid: number) {
  const found = new Set<number>()
  const queue = [pid]
  let budget = 1024
  for (const parent of queue) {
    const root = '/proc/' + parent + '/task'
    for (const tid of readdirSync(root)) {
      if (--budget < 0) throw Error('process tree too large')
      const ids = readFileSync(root + '/' + tid + '/children', 'utf8').trim()
      if (!ids) continue
      for (const child of ids.split(/\s+/).map(Number)) {
        if (found.has(child)) continue
        if (!Number.isSafeInteger(child) || child <= 0 || found.size >= 256)
          throw Error('invalid process tree')
        const stat = readFileSync('/proc/' + child + '/stat', 'utf8')
        const [state, ppid] = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
        if (Number(ppid) !== parent || ['Z', 'X'].includes(state)) continue
        found.add(child)
        queue.push(child)
      }
    }
  }
  return found
}

export function shellProbe(pid: number) {
  if (process.platform !== 'linux') return
  try {
    const initial = children(pid)
    return () => {
      try {
        return [...children(pid)].some((child) => !initial.has(child))
      } catch {
        return undefined
      }
    }
  } catch {
    return
  }
}

// Never include upstream diagnostics in the workbench error.
export function nativeTimeout(message: unknown) {
  return (
    typeof message === 'string' &&
    /\b(?:timed\s*out|(?:request|connection|read|stream|tool|gateway|execution|command|idle|operation) timeout|timeout (?:after|of|waiting|exceeded|reached)|ETIMEDOUT|deadline exceeded)\b|^timeout$|超时/i.test(
      message.slice(0, 2048),
    )
  )
}
export const requestTimeout = '原生 CLI 报告请求超时，请检查模型网关与连接。Egri 未触发无进展中断。'

// The standalone development worker consumes codex exec JSONL and Claude
// stream-json, not the app-server/ACP adapters used by interactive sessions.
export class WorkerActivity {
  progress: () => void = () => {}
  private check?: ReturnType<typeof shellProbe>
  private running = 0
  private shellsOnly = false
  private tools = new Foreground({
    executing: (count, _, shellsOnly) => {
      this.running = count
      this.shellsOnly = !!shellsOnly
    },
  })
  start(pid: number) {
    this.check = shellProbe(pid)
  }
  busy() {
    return this.running > 0 && (!this.shellsOnly || this.check?.() !== false)
  }
  receive(row: Frame) {
    if (row.isMeta || row.isReplay || row.isSidechain || row.parent_tool_use_id || row.parent_agent_id)
      return
    const item = obj(row.item)
    if (
      row.type === 'item.started' &&
      ['command_execution', 'file_change', 'mcp_tool_call', 'web_search'].includes(str(item.type))
    )
      this.tools.start(str(item.id), item.type === 'command_execution')
    if (row.type === 'item.completed') this.tools.end(str(item.id))
    if (row.type === 'result' || row.type === 'turn.completed') this.tools.clear()
    const parts = obj(row.message).content
    if (!Array.isArray(parts)) return
    for (const part of parts.map(obj)) {
      if (row.type === 'assistant' && part.type === 'tool_use' && str(part.name))
        this.tools.start(str(part.id), part.name === 'Bash' || part.name === 'PowerShell')
      if (row.type === 'user' && part.type === 'tool_result') this.tools.end(str(part.tool_use_id))
    }
  }
}
