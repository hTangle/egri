import { obj, str, type Frame, type Output } from './protocol.ts'
import { taskText, toolText } from './steps.ts'

type Status = 'pending' | 'in_progress' | 'completed' | 'cancelled'
export type Todo = { content: string; status: Status; id?: string }
export type TodoUpdate = Todo[] | { id: string; content?: string; status?: Status | 'deleted' }

const limit = 200
function status(value: unknown): Status | undefined {
  if (value === 'inProgress') return 'in_progress'
  if (value === 'canceled') return 'cancelled'
  if (value === 'pending' || value === 'in_progress' || value === 'completed' || value === 'cancelled')
    return value
}

function label(value: unknown) {
  const text = taskText(str(value)).replace(/\s+/g, ' ').trim()
  return text.length > 300 ? text.slice(0, 300) + '…' : text
}
function taskId(value: unknown) {
  const id = str(value)
  return /^[\w-]{1,128}$/.test(id) ? id : ''
}

// Codex, ACP and TodoWrite replace the entire plan. Only an explicit empty
// array clears it. A malformed frame must not erase the previous snapshot.
function snapshot(value: unknown, tasks = false) {
  if (!Array.isArray(value) || value.length > limit) return
  const items: Todo[] = []
  for (const entry of value) {
    const row = obj(entry)
    const content = label(tasks ? row.subject : (row.step ?? row.content ?? row.title))
    const state = status(row.status)
    const id = tasks ? taskId(row.id) : ''
    if (!content || !state || (tasks && !id)) return
    items.push({ content, status: state, ...(id && { id }) })
  }
  return items
}

export function reportPlan(out: Output, value: unknown) {
  const items = snapshot(value)
  if (items) out.todos?.(items)
}

// Some ACP adapters report a successful TodoWrite as a tool update instead
// of publishing a plan. Arguments and results may arrive in separate frames.
export function acpTodos(out: Output) {
  const calls = new Map<string, Todo[] | undefined>()
  return (update: Frame) => {
    const id = str(update.toolCallId)
    if (!id || id.length > 512) return
    if (!calls.has(id)) {
      if (calls.size >= 64 || !/^todo_?write$/i.test(str(update.name) || str(update.title))) return
      calls.set(id, undefined)
    }
    const input = obj(update.rawInput)
    if (input.todos !== undefined) calls.set(id, snapshot(input.todos))
    if (update.status === 'completed') {
      const result = obj(update.rawOutput)
      const rows = obj(result.metadata).todos ?? result.todos ?? calls.get(id)
      if (!result.error) reportPlan(out, rows)
    }
    if (['completed', 'failed', 'cancelled'].includes(str(update.status))) calls.delete(id)
  }
}

// Claude Tasks also supports incremental changes keyed by the native task ID.
// Never infer an ID from display order or mark the list done when the turn ends.
export function applyTodos(previous: Todo[], change: TodoUpdate): Todo[] {
  if (Array.isArray(change)) return change
  const tasks = previous.filter((t) => t.id)
  const index = tasks.findIndex((t) => t.id === change.id)
  if (change.status === 'deleted') return index < 0 ? previous : tasks.filter((t) => t.id !== change.id)
  const before = tasks[index]
  const content = change.content || before?.content
  if (!content || (index < 0 && tasks.length >= limit)) return previous
  const next = { id: change.id, content, status: change.status ?? before?.status ?? 'pending' }
  if (index < 0) tasks.push(next)
  else tasks[index] = next
  return tasks
}

export function claudeTodos(out: Output) {
  // Hold only the fields needed to interpret a successful tool result.
  const pending = new Map<string, (result: Frame, part: Frame) => void>()
  return (part: Frame, result?: unknown) => {
    if (part.type === 'tool_result') {
      const id = str(part.tool_use_id)
      const commit = pending.get(id)
      pending.delete(id)
      const reply = obj(result)
      if (!part.is_error && reply.success !== false && !reply.error && !reply.detachedToolCall)
        commit?.(reply, part)
      return
    }
    const call = str(part.id)
    if (!call || call.length > 512 || pending.size >= 64) return
    const input = obj(part.input)
    if (part.name === 'TodoWrite') {
      const list = snapshot(input.todos)
      pending.set(call, (r) => {
        const items = r.newTodos === undefined ? list : snapshot(r.newTodos)
        if (items) out.todos?.(items)
      })
    } else if (part.name === 'TaskList') {
      pending.set(call, (r) => {
        const tasks = snapshot(r.tasks, true)
        if (tasks) out.todos?.(tasks)
      })
    } else if (part.name === 'TaskCreate') {
      const subject = label(input.subject)
      pending.set(call, (r, reply) => {
        const task = obj(r.task)
        const id = taskId(
          task.id ?? toolText(reply.content)?.match(/^Task #(\d+) created successfully\b/)?.[1],
        )
        const content = label(task.subject) || subject
        if (id && content) out.todos?.({ id, content, status: 'pending' })
      })
    } else if (part.name === 'TaskUpdate') {
      const id = taskId(input.taskId)
      const content = label(input.subject)
      const state = input.status === 'deleted' ? 'deleted' : status(input.status)
      if (id && (content || state))
        pending.set(call, (r) => {
          if (r.taskId !== undefined && r.taskId !== id) return
          const changed = obj(r.statusChange).to
          out.todos?.({
            id,
            content,
            status: changed === 'deleted' ? 'deleted' : (status(changed) ?? state),
          })
        })
    }
  }
}
