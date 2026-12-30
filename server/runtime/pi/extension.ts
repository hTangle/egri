// Loaded by Pi, not by the workbench. Keep this module free of Egri dependencies.
import { renameSync, writeFileSync } from 'node:fs'

type Context = {
  sessionManager: { getSessionId(): string }
  getContextUsage(): { tokens: number | null; contextWindow: number } | undefined
  ui: { confirm(title: string, message: string): Promise<boolean> }
  signal?: AbortSignal
}
type Events = {
  tool_call: { toolName: string; toolCallId: string; input: Record<string, unknown> }
  session_start: unknown
  before_agent_start: { systemPrompt: string }
  message_end: {
    message: { role: string; usage?: Record<string, number>; provider?: string; model?: string }
  }
}
type Pi = {
  on<K extends keyof Events>(name: K, handler: (event: Events[K], ctx: Context) => unknown): void
}

export default function egriPi(pi: Pi) {
  const file = process.env.EGRI_PI_STATUS
  delete process.env.EGRI_PI_STATUS
  delete process.env.EGRI_PI_EXTENSION
  delete process.env.PI_ACP_PI_COMMAND
  let ready = false
  let denied = false
  const counts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  let measured = false
  let model: string | undefined

  function publish(ctx: Context) {
    if (!file) return
    const context = measured ? ctx.getContextUsage() : undefined
    const record = {
      id: ctx.sessionManager.getSessionId(),
      usage: measured ? counts : undefined,
      context: context?.tokens ?? undefined,
      limit: context?.contextWindow,
      model,
    }
    writeFileSync(file + '.new', JSON.stringify(record), { mode: 0o600 })
    renameSync(file + '.new', file)
    ready = true
  }

  pi.on('before_agent_start', ({ systemPrompt }) => ({
    systemPrompt:
      systemPrompt +
      '\n需要操作文件或运行命令时，请通过原生工具接口调用。工作台会在执行前单独询问用户。不要在正文中模拟工具调用。',
  }))
  pi.on('tool_call', async (event, ctx) => {
    const block = { block: true, reason: '操作未获工作台单次授权。请停止，不要换用其他工具重试。' }
    if (!ready || denied || ctx.signal?.aborted) return block
    if (['read', 'find', 'ls', 'grep'].includes(event.toolName)) return
    if (!['write', 'edit', 'bash'].includes(event.toolName)) return block
    try {
      const { toolName, toolCallId, input } = event
      const message = JSON.stringify({ toolName, toolCallId, input })
      if ((await ctx.ui.confirm('Egri Pi', message)) && !ctx.signal?.aborted) return
    } catch {
      // A missing or disconnected UI must never grant a tool call.
    }
    denied = true
    return block
  })
  pi.on('message_end', ({ message }, ctx) => {
    if (message.role !== 'assistant' || !message.usage) return
    const u = message.usage
    const keys = Object.keys(counts) as (keyof typeof counts)[]
    if (!keys.every((k) => Number.isSafeInteger(u[k]) && u[k] >= 0)) return
    if (!keys.some((k) => u[k] > 0)) return
    for (const k of keys) counts[k] += u[k]
    measured = true
    if (message.provider && message.model) model = message.provider + '/' + message.model
    publish(ctx)
  })
  pi.on('session_start', (_, ctx) => publish(ctx))
}
