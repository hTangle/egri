import { request as http, type IncomingMessage } from 'node:http'
import { request as https } from 'node:https'
import { createInterface } from 'node:readline'
import { timeoutDefaults } from '../timeouts.ts'
import type { Result } from '../shared.ts'
import { executionDeadline } from './execution-deadline.ts'
import { failureNotices } from './reply-progress.ts'
import type { Model } from './hub.ts'

// Group questions and scheduled runs have no scheduling tools. Read the stream
// for liveness, but release only a complete answer to the existing privacy checks.
async function readAnswer(response: IncomingMessage, progress: () => void): Promise<Result> {
  const stream = response.headers['content-type']?.startsWith('text/event-stream')
  let answer = ''
  let usage: Result['usage']
  let finished = false
  let data: string[] = []
  function consume() {
    if (!data.length) return
    const raw = data.join('\n').trim()
    data = []
    if (!raw) return
    if (raw === '[DONE]') {
      finished = true
      return true
    }
    const row = JSON.parse(raw)
    const choice = row.choices?.[0]
    const part = stream ? choice?.delta : choice?.message
    if (row.error || part?.tool_calls?.length || part?.function_call) throw Error('模型未返回完整答复')
    if (row.usage) {
      usage = {
        input: row.usage.prompt_tokens,
        output: row.usage.completion_tokens,
        cacheRead: row.usage.prompt_tokens_details?.cached_tokens,
      }
    }
    if (choice?.finish_reason && choice.finish_reason !== 'stop') throw Error('模型答复提前结束')
    if (
      [part?.content, part?.reasoning_content, part?.reasoning].some(
        (value) => typeof value === 'string' && value.trim(),
      )
    )
      progress()
    if (typeof part?.content === 'string') answer += part.content
    if (answer.length > 300000) throw Error('模型答复过长')
    if (!stream || choice?.finish_reason === 'stop') finished = true
  }
  let done = false
  const lines = createInterface({ input: response, crlfDelay: Infinity })
  for await (const line of lines) {
    if (!stream) data.push(line)
    else if (!line && consume()) {
      done = true
      break
    } else if (line.startsWith('data:')) data.push(line.slice(5))
  }
  consume()
  if ((!done && !response.complete) || !finished || !answer.trim()) throw Error('模型未返回完整答复')
  return { answer, usage }
}

export async function idleCompletion(
  model: Model,
  name: string,
  messages: object[],
  signal: AbortSignal,
  idleMinutes = timeoutDefaults.teamIdleMinutes,
): Promise<Result> {
  const timeout = new AbortController()
  const active = AbortSignal.any([signal, timeout.signal])
  const deadline = executionDeadline('idleOnly', () => timeout.abort(), { idleMinutes })
  let response: IncomingMessage | undefined
  try {
    const url = new URL(model.url.replace(/\/$/, '') + '/chat/completions')
    // Use the turn's signal for both header and body waits. Do not add a shorter
    // transport deadline, follow redirects or retry a potentially billed request.
    const request = url.protocol === 'https:' ? https : http
    response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = request(
        url,
        {
          method: 'POST',
          signal: active,
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + model.token },
        },
        resolve,
      )
      req.on('error', reject)
      req.end(
        JSON.stringify({ model: name, messages, stream: true, stream_options: { include_usage: true } }),
      )
    })
    if (response.statusCode !== 200) throw Error('模型请求失败')
    const result = await readAnswer(response, deadline.progress)
    active.throwIfAborted()
    return result
  } catch (error) {
    if (timeout.signal.aborted && !signal.aborted) {
      const failure = idleMinutes === timeoutDefaults.teamIdleMinutes ? 'assistantIdle' : 'configuredIdle'
      return { failure, error: failureNotices[failure] }
    }
    throw error
  } finally {
    deadline.stop()
    response?.destroy()
  }
}
