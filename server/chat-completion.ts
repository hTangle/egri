import { permits, type Security } from './assistant-security.ts'
import { safeContent } from './assistant-content.ts'
import { timeoutDefaults } from '../timeouts.ts'
import { turnActions } from './assistant-actions.ts'
import { idleCompletion, type ToolCall } from './idle-completion.ts'
import type { Model } from './hub.ts'
import type { Result, VisionImage, AssistantAction } from '../shared.ts'
import { imageUrl } from './vision.ts'
import { displayText, parseEnvelope, unconfirmedAction, unconfirmedReceipt } from './reply-envelope.ts'
import { privateOutput } from './bot-privacy.ts'
import { toolInput, toolSchema, type ScheduleTool } from './runtime/schedule-tool.ts'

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
  names?: AssistantAction[],
  security?: Security,
): Promise<Result> {
  if (security) {
    for (const text of [system, inputs.at(-1)?.content ?? '']) {
      if (!(await safeContent(text))) {
        security.log('prompt', 'sensitive')
        return { error: '本轮资料可能含有凭据，未发送到模型。' }
      }
    }
    const kept = []
    for (const item of inputs.slice(0, -1)) {
      if (await safeContent(item.content)) kept.push(item)
      else security.log('prompt', 'filtered')
    }
    inputs = [...kept, ...inputs.slice(-1)]
    if (!security.valid()) throw Error('授权已变化')
  }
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
  const turn = turnActions(names)
  const schemas = [...(schedule && !idleOnly ? [toolSchema] : []), ...turn.tools.map((t) => t.schema)]
  const tools = schemas.length
    ? schemas.map(({ name, description, inputSchema }) => ({
        type: 'function',
        function: { name, description, parameters: inputSchema },
      }))
    : undefined
  const deadline = idleOnly
    ? signal
    : AbortSignal.any([signal, AbortSignal.timeout(timeouts.requestSeconds * 1000)])
  async function complete() {
    if (idleOnly)
      return idleCompletion(model, name || model.name, messages, signal, timeouts.teamIdleMinutes, tools)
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
    const message = data.choices[0].message
    const u = data.usage
    return {
      answer: message.content ?? undefined,
      toolCalls: message.tool_calls,
      usage: u && {
        input: u.prompt_tokens,
        output: u.completion_tokens,
        cacheRead: u.prompt_tokens_details?.cached_tokens,
      },
    }
  }
  const totals = { input: 0, output: 0, cacheRead: 0 }
  let measured = true
  let cached = true
  for (let round = 0; round < 4; round++) {
    const result = await complete()
    if ('error' in result && result.error) return result
    const { answer: content, toolCalls, usage } = result
    measured &&= !!usage
    cached &&= usage?.cacheRead !== undefined
    totals.input += usage?.input ?? 0
    totals.output += usage?.output ?? 0
    totals.cacheRead += usage?.cacheRead ?? 0
    const consumed = measured ? { ...totals, cacheRead: cached ? totals.cacheRead : undefined } : undefined
    if (!toolCalls?.length) {
      if (typeof content !== 'string' || !content) throw new Error()
      return turn.finish({ answer: content, usage: consumed })
    }
    if (!tools || toolCalls.length > 4 || round === 3) throw Error('工具调用未完成')
    // Only a single kind of operation per batch. Never commit a prefix
    // of a malformed schedule batch or use answer text as arguments.
    const scheduling = toolCalls.some((c) => c.function?.name === toolSchema.name)
    if (
      scheduling &&
      (!schedule || idleOnly || toolCalls.some((c) => c.function?.name !== toolSchema.name))
    )
      throw Error('未授权的工具组合')
    const calls = toolCalls.map((call) => {
      const op = call.function?.name
      if (security && (!op || !permits(security.scope, op) || !schemas.some((s) => s.name === op))) {
        security.log(op, 'scope')
        throw Error('未知工具')
      }
      const tool = turn.tools.find((t) => t.schema.name === call.function?.name)
      if (!scheduling && !tool) throw Error('未知工具')
      const arg = call.function.arguments
      const value =
        typeof arg === 'string' && arg.trimStart().startsWith('{') ? parseEnvelope(arg) : undefined
      return { call, tool, input: scheduling ? toolInput.safeParse(value).data : value }
    })
    if (scheduling && calls.some((c) => !c.input)) {
      const body = typeof content === 'string' ? displayText(content) : undefined
      const safe = body && !privateOutput(body) && !unconfirmedAction(body) && !unconfirmedReceipt(body)
      return { answer: (safe ? body + '\n\n' : '') + '定时任务参数无效，本次操作未执行。', usage: consumed }
    }
    messages.push({ role: 'assistant', content: content ?? null, tool_calls: toolCalls })
    for (const { call, input, tool } of calls) {
      deadline.throwIfAborted()
      if (security && !security.valid()) {
        security.log(call.function.name, 'revoked')
        throw Error('授权已变化')
      }
      const text = tool
        ? await tool.call(input).catch(() => '参数无效，本次操作未执行。请直接回答问题。')
        : schedule!.call(input).text
      const safe = await safeContent(text)
      if (security && !security.valid()) {
        security.log(call.function.name, 'revoked')
        throw Error('授权已变化')
      }
      security?.log(call.function.name, safe ? 'allowed' : 'sensitive')
      messages.push({ role: 'tool', tool_call_id: call.id, content: safe ? text : '结果已隐藏。' })
    }
    if (turn.terminal()) return turn.finish({ usage: consumed })
    if (!scheduling && content?.trim()) return turn.finish({ answer: content, usage: consumed })
  }
  throw Error('工具调用超出上限')
}
