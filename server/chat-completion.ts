import { timeoutDefaults } from '../timeouts.ts'
import { idleCompletion } from './idle-completion.ts'
import type { Model } from './hub.ts'
import type { Result, VisionImage } from '../shared.ts'
import { imageUrl } from './vision.ts'
import { displayText, parseEnvelope, unconfirmedAction, unconfirmedReceipt } from './reply-envelope.ts'
import { privateOutput } from './bot-privacy.ts'
import { toolInput, toolSchema, type ScheduleTool } from './runtime/schedule-tool.ts'

type ToolCall = { id: string; function: { name: string; arguments: string } }

export async function chatCompletion(
  model: Model,
  name: string | undefined,
  system: string,
  inputs: { role: string; content: string }[],
  signal: AbortSignal,
  images?: VisionImage[],
  schedule?: ScheduleTool,
  idleOnly = false,
  timeouts: Pick<typeof timeoutDefaults, 'requestSeconds' | 'teamIdleMinutes'> = timeoutDefaults,
): Promise<Result> {
  const messages: object[] = [
    { role: 'system', content: system },
    ...inputs.map((item, i) =>
      images && i === inputs.length - 1
        ? {
            ...item,
            content: [
              { type: 'text', text: item.content },
              ...images.map((img) => ({ type: 'image_url', image_url: { url: imageUrl(img) } })),
            ],
          }
        : item,
    ),
  ]
  if (idleOnly) return idleCompletion(model, name || model.name, messages, signal, timeouts.teamIdleMinutes)
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeouts.requestSeconds * 1000)])
  const tools = schedule
    ? [
        {
          type: 'function',
          function: {
            name: toolSchema.name,
            description: toolSchema.description,
            parameters: toolSchema.inputSchema,
          },
        },
      ]
    : undefined
  const totals = { input: 0, output: 0, cacheRead: 0 }
  let measured = true
  let cached = true
  for (let round = 0; round < 4; round++) {
    const response = await fetch(model.url.replace(/\/$/, '') + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + model.token },
      signal: deadline,
      body: JSON.stringify({ model: name || model.name, messages, tools }),
    })
    if (!response.ok) throw new Error()
    const data = (await response.json()) as {
      choices: [{ message: { content: string | null; tool_calls?: ToolCall[] } }]
      usage?: {
        prompt_tokens: number
        completion_tokens: number
        prompt_tokens_details?: { cached_tokens?: number }
      }
    }
    const m = data.choices[0].message
    const usage = data.usage
    measured &&= !!usage
    cached &&= usage?.prompt_tokens_details?.cached_tokens !== undefined
    totals.input += usage?.prompt_tokens ?? 0
    totals.output += usage?.completion_tokens ?? 0
    totals.cacheRead += usage?.prompt_tokens_details?.cached_tokens ?? 0
    const consumed = measured ? { ...totals, cacheRead: cached ? totals.cacheRead : undefined } : undefined
    if (!m.tool_calls?.length) {
      if (typeof m.content !== 'string' || !m.content) throw new Error()
      return { answer: m.content, usage: consumed }
    }
    if (!schedule || m.tool_calls.length > 4 || round === 3) throw Error('工具调用未完成')
    // Check the whole batch before the first side effect. A bad argument
    // should neither commit a prefix of the batch nor discard a separate answer.
    const calls = m.tool_calls.map((call) => {
      if (call.function?.name !== toolSchema.name) throw Error('未知工具')
      const arg = call.function.arguments
      const input =
        typeof arg === 'string' && arg.trimStart().startsWith('{') ? parseEnvelope(arg) : undefined
      return { call, input: toolInput.safeParse(input).data }
    })
    if (calls.some((c) => !c.input)) {
      const body = typeof m.content === 'string' ? displayText(m.content) : undefined
      const safe = body && !privateOutput(body) && !unconfirmedAction(body) && !unconfirmedReceipt(body)
      return { answer: (safe ? body + '\n\n' : '') + '定时任务参数无效，本次操作未执行。', usage: consumed }
    }
    messages.push({ role: 'assistant', content: m.content, tool_calls: m.tool_calls })
    for (const { call, input } of calls) {
      deadline.throwIfAborted()
      const reply = schedule.call(input)
      messages.push({ role: 'tool', tool_call_id: call.id, content: reply.text })
    }
  }
  throw Error('工具调用超出上限')
}
