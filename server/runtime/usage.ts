import type { TurnUsage } from '../../shared.ts'
import { obj, str } from './protocol.ts'
import type { Frame } from './protocol.ts'

const count = (n: unknown) => (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined)
function plus(a?: number, b?: number) {
  return a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0)
}
export function sumTokens(a: TurnUsage, b: TurnUsage): TurnUsage {
  return {
    input: plus(a.input, b.input),
    output: plus(a.output, b.output),
    cacheRead: plus(a.cacheRead, b.cacheRead),
    cacheWrite: plus(a.cacheWrite, b.cacheWrite),
  }
}

// Anthropic and OpenCode report uncached input separately. Codex already includes cache reads.
export function claudeUsage(v: Frame): TurnUsage {
  const input = count(v.input_tokens),
    cacheRead = count(v.cache_read_input_tokens),
    cacheWrite = count(v.cache_creation_input_tokens)
  return {
    input: input === undefined ? undefined : input + (cacheRead ?? 0) + (cacheWrite ?? 0),
    output: count(v.output_tokens),
    cacheRead,
    cacheWrite,
  }
}

export class ClaudeMeter {
  private before: TurnUsage = {}
  private last: Frame = {}
  private completed: TurnUsage = {}
  // Stream-json usage is per result. An in-flight insertion can cause a
  // second result on the same process even when queued_turn_count is zero.
  result(usage: Frame) {
    this.completed = sumTokens(this.completed, claudeUsage(usage))
    this.before = this.completed
    this.last = {}
    return { ...this.completed }
  }
  start(initial: Frame) {
    this.before = sumTokens(this.before, claudeUsage(this.last))
    this.last = initial
  }
  delta(values: Frame) {
    this.last = { ...this.last, ...values }
    const last = claudeUsage(this.last)
    return {
      ...sumTokens(this.before, last),
      context: last.input === undefined ? undefined : last.input + (last.output ?? 0),
    }
  }
}
const groups: Record<string, string> = {
  system_prompt: '系统提示词',
  system_tools: '工具定义',
  mcp_tools: 'MCP 工具',
  mcp_instructions: 'MCP 说明',
  custom_agents: '子智能体',
  memory_files: '记忆文件',
  skills: '技能',
  messages: '对话消息',
}
export function claudeContext(data: Frame): TurnUsage {
  const context = count(data.totalTokens),
    limit = count(data.maxTokens)
  if (!context || !limit) return {}
  const breakdown = []
  for (const category of (Array.isArray(data.categories) ? data.categories : []).map(obj)) {
    if (category.isDeferred || (category.kind && category.kind !== 'used')) continue
    const id = str(category.id) || str(category.name).toLowerCase().replace(/ +/g, '_')
    const tokens = count(category.tokens)
    if (tokens && Object.hasOwn(groups, id)) breakdown.push({ label: groups[id], tokens })
  }
  const enabled = data.isAutoCompactEnabled
  const threshold = count(data.autoCompactThreshold)
  const nativeAutoCompact =
    typeof enabled === 'boolean'
      ? { enabled, ...(enabled && threshold && threshold <= limit ? { threshold } : {}) }
      : undefined
  return { context, limit, breakdown, nativeAutoCompact }
}

export class CodexMeter {
  private previous?: number
  private turn: TurnUsage = {}
  update(frame: Frame) {
    const last = obj(frame.last)
    const total = count(obj(frame.total).totalTokens)
    // total is thread-wide, including earlier turns on resume. Count only fresh snapshots.
    if (total !== undefined && total === this.previous) return
    if (count(last.inputTokens) === undefined || count(last.outputTokens) === undefined) return
    this.previous = total
    this.turn = sumTokens(this.turn, {
      input: count(last.inputTokens),
      output: count(last.outputTokens),
      cacheRead: count(last.cachedInputTokens),
      cacheWrite: count(last.cacheWriteInputTokens),
    })
    return {
      ...this.turn,
      context: count(last.totalTokens) ?? plus(count(last.inputTokens), count(last.outputTokens)),
      limit: count(frame.modelContextWindow),
    }
  }
}

export function acpUsage(v: Frame): TurnUsage {
  const total = count(v.totalTokens),
    output = count(v.outputTokens),
    cacheRead = count(v.cachedReadTokens),
    cacheWrite = count(v.cachedWriteTokens)
  const input =
    total !== undefined && output !== undefined && total >= output ? total - output : count(v.inputTokens)
  return { input, output, cacheRead, cacheWrite }
}

export function acpContext(v: Frame) {
  const context = count(v.used),
    limit = count(v.size)
  return context !== undefined && limit ? { context, limit } : {}
}
