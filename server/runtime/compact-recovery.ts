import { randomUUID } from 'node:crypto'
import type { Compaction, TurnUsage } from '../../shared.ts'
import { Problem } from '../hub.ts'
import type { Ledger } from '../ledger.ts'
import type { Execute } from './execute.ts'
import type { Output, Prompt } from './protocol.ts'
import type { Turn } from './turn.ts'
import { sumTokens } from './usage.ts'

const summarize = '/compact 保留用户最后的任务和约束、已完成的操作与结果、未完成的步骤和需要确认的事项。'
const proceed =
  '工作台已恢复上下文。先核对摘要和实际进度，只继续用户最近一项尚未完成的任务。不要重复已完成的操作。若任务、授权或执行结果不明确，请停下向用户确认。'
const unsafe = '本轮有未确认的指令、审批或工具结果，已停止自动恢复，请核对执行记录。'

type Recovery = {
  run: Turn
  ledger: Ledger
  session: string
  turnId: string
  model: string
  check: () => string
}

// Keep the same turn, cancellation, queue and deadline. Only the first process
// has the failure callback. Both following invocations use the bare executor.
export function withCompactRecovery(invoke: Execute, options: Recovery): Execute {
  const { run, ledger, session, turnId, model, check } = options
  return async (file, prompt, out, signal) => {
    let requested = false
    let ready = false
    const error = await invoke(
      file,
      prompt,
      {
        ...out,
        recoverCompact() {
          requested = true
          ready = run.canRecover
          out.steering?.()
        },
        close() {
          if (!ready) out.close()
        },
      },
      signal,
    )
    const original = run.compaction
    if (!requested || !error || signal.aborted || original?.state !== 'failed') return error
    if (!ready || !run.canRecover) return unsafe
    const recovery: NonNullable<Compaction['recovery']> = {
      reason: original.reason || '原生自动压缩失败',
      elapsedMs: original.elapsedMs,
      retries: original.retries,
    }
    const context = {
      agent: prompt.agent,
      directory: prompt.directory,
      gatewayUsage: prompt.gatewayUsage,
    }
    // Finish the first charge before checking budgets for the next two.
    ledger.finish(turnId, 'failed', run.usage, 'compact')
    const attempt = async (source: string, next: Prompt, target: Output) => {
      const before = run.usage
      let usage: TurnUsage | undefined
      const result = await ledger.track(
        {
          scope: 'dev',
          session,
          job: randomUUID(),
          origin: turnId,
          agent: prompt.agent,
          model: next.model,
          source,
        },
        signal,
        async () => {
          if (next.manualCompact) {
            out.phase?.('compacting')
            target.compact?.({ state: 'running', retries: 0 })
          } else out.phase?.('starting')
          const failure = await invoke(
            file,
            next,
            {
              ...target,
              usage(values) {
                usage = { ...usage, ...values }
                out.usage({
                  ...usage,
                  ...sumTokens(before ?? {}, usage),
                  usd:
                    before?.usd === undefined && usage.usd === undefined
                      ? undefined
                      : (before?.usd ?? 0) + (usage.usd ?? 0),
                })
              },
            },
            signal,
          )
          return {
            usage,
            error:
              failure ||
              (next.manualCompact && run.compaction?.state !== 'completed'
                ? '未收到独立模型的压缩成功确认，已停止续接。'
                : undefined),
          }
        },
      )
      return result.error
    }
    let compressed = false
    try {
      const nativeId = check()
      const compact: Output = {
        compact: (status) => out.compact?.({ ...status, model, recovery }),
        native(id) {
          if (id !== nativeId) run.abort('压缩时原生会话发生变化，已停止续接。')
        },
        delta() {},
        finish() {},
        close() {},
        withdraw() {},
        usage() {},
        ask(_id, _name, _args, reply) {
          reply(false)
          run.abort(unsafe)
        },
        tool() {
          run.abort(unsafe)
        },
        step() {
          run.abort(unsafe)
        },
      }
      const failed = await attempt(
        '压缩恢复',
        {
          ...context,
          nativeId,
          text: summarize,
          manualCompact: true,
          model,
          permission: 'default',
        },
        compact,
      )
      if (failed) return '自动恢复未完成。' + failed
      compressed = true
      if (!run.canRecover || check() !== nativeId) return '上下文已压缩，当前状态不允许自动续接。'
      return await attempt(
        '恢复续接',
        {
          ...context,
          nativeId,
          text: proceed,
          model: prompt.model,
          effort: prompt.effort,
          permission: prompt.permission,
        },
        {
          ...out,
          native(id) {
            out.native(id)
            if (!run.stopped) run.markResumed()
          },
        },
      )
    } catch (cause) {
      const reason =
        cause instanceof Problem && cause.statusCode === 429
          ? cause.message
          : '请检查会话权限、原生会话和模型配置。'
      return (compressed ? '已压缩，未能自动续接。' : '未能自动恢复。') + reason
    }
  }
}
