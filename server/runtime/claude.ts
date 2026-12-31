import { BackgroundTasks } from './claude-background.ts'
import { reviewPolicy } from './review-brief.ts'
import { assistantOptions } from '../runner.ts'
import { claudeContent } from '../vision.ts'
import { allowedTool, claudeSchedule } from './schedule-mcp.ts'
import { randomUUID } from 'node:crypto'
import { claudeQuestion } from './questions.ts'
import { claudeCompaction } from './claude-compact.ts'
import { manualCompact, modelPattern } from '../../shared.ts'
import { claudeContext, ClaudeMeter } from './usage.ts'
import { credential, toolText } from './steps.ts'
import { obj, str } from './protocol.ts'
import type { Factory, Frame, Steer } from './protocol.ts'

export const claude: Factory = (prompt, ch) => {
  const schedule = prompt.schedule && claudeSchedule(prompt.schedule, ch.write)
  const review = prompt.permission === 'read-only'
  const mode = review
    ? 'dontAsk'
    : prompt.permission === 'full-access'
      ? 'bypassPermissions'
      : prompt.permission || 'default'
  const full = mode === 'bypassPermissions'
  const id = prompt.nativeId || randomUUID()
  const meter = new ClaudeMeter()
  // 'next' writes to stdin immediately. 'now' aborts the active generation.
  // The CLI can consume this at a tool boundary or in a following native turn.
  const replay =
    !prompt.manualCompact &&
    (prompt.images ?? []).reduce((n, img) => n + img.data.length, 0) < 7 * 1024 * 1024
  let pending: { uuid: string; settle: Parameters<Steer>[1] } | undefined
  const insert: Steer = (input, settle) => {
    const uuid = randomUUID()
    pending = { uuid, settle }
    ch.write({
      type: 'user',
      session_id: id,
      uuid,
      priority: 'next',
      parent_tool_use_id: null,
      message: { role: 'user', content: input.text },
    })
    return 'await-replay'
  }
  let statsId = ''
  let waiting: ReturnType<typeof setTimeout> | undefined
  let model = ''
  let initialModel = ''
  let started = false
  let content = false
  const manual = prompt.manualCompact || manualCompact('claude', prompt.text)
  let nextTurn: ReturnType<typeof setTimeout> | undefined
  function clearGap() {
    clearTimeout(nextTurn)
    nextTurn = undefined
  }
  function awaitNextTurn() {
    // Only bound the gap between results and the next init, never a model
    // response or a tool approval. Never resend an unacknowledged instruction.
    // Restored notifications can straddle /compact, even before its first status.
    if (manual || compact.running || background.size || executing.size) return
    nextTurn ??= setTimeout(() => ch.done('Claude 未返回后续轮次，请核对会话记录后再继续'), 15000)
    nextTurn.unref()
  }
  let message = ''
  let block = -1
  let key = ''
  const activeTools = new Set<string>()
  const background = new BackgroundTasks(ch)
  // Only a native root tool invocation can hold the foreground clock. UI step
  // previews, text, retry events and untrusted output never establish liveness.
  const executing = new Map<string, number | undefined>()
  function reportExecution() {
    ch.executing?.(executing.size, executing.size === 1 ? executing.values().next().value : undefined)
  }
  function endExecution(call: string) {
    if (executing.delete(call)) reportExecution()
  }
  let held = false
  let settled: NodeJS.Timeout | undefined
  function finishUsage() {
    held = false
    ch.steering?.()
    statsId = randomUUID()
    ch.phase?.('finishing')
    waiting = setTimeout(() => ch.done(), 1800)
    waiting.unref()
    ch.write({
      type: 'control_request',
      request_id: statsId,
      request: { subtype: 'get_context_usage', detail: 'summary' },
    })
  }
  let uncertain = false
  function control(request: Frame) {
    ch.write({ type: 'control_request', request_id: randomUUID(), request })
  }
  const compact = claudeCompaction(
    ch,
    () => {
      clearGap()
      control({ subtype: 'interrupt' })
    },
    manual,
    () => !uncertain && !pending && !activeTools.size && !background.size,
  )
  const parents = new Map<string, string>()
  function permission(requestId: string, request: Frame) {
    const name = str(request.tool_name)
    const input = obj(request.input)
    const respond = (allow: boolean, answers?: Record<string, string>) => {
      if (!allow) endExecution(str(request.tool_use_id))
      ch.write({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: requestId,
          response: allow
            ? { behavior: 'allow', updatedInput: answers ? { questions: input.questions, answers } : input }
            : { behavior: 'deny', message: 'The workspace denied this request. Do not retry.' },
        },
      })
    }
    if (
      review ||
      !started ||
      request.subtype !== 'can_use_tool' ||
      !name ||
      (full && name === 'EnterPlanMode') ||
      (name !== 'ExitPlanMode' &&
        (prompt.privateTask || !/^mcp__[^\s]+__[^\s]+$/.test(name)) &&
        !Object.keys(input).length) ||
      request.input !== input
    )
      return respond(false)
    if (name === 'AskUserQuestion')
      return claudeQuestion(ch, requestId, input, str(request.tool_use_id), (answers) =>
        respond(!!answers, answers),
      )
    const call = str(request.tool_use_id)
    const parent = str(request.parent_tool_use_id) || parents.get(call)
    const kind = str(obj(request.decision_reason).type)
    ch.ask(requestId, name, input, respond, call, {
      child: !!(parent || request.agent_id || request.parent_agent_id || request.isSidechain),
      parent,
      reason: kind === 'mode' || kind === 'rule' || kind === 'sandbox' ? kind : undefined,
    })
  }
  return {
    args: [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      ...(prompt.continuation
        ? [
            '--strict-mcp-config',
            '--tools',
            'Read,Glob,Grep,Edit,Write,Bash,AskUserQuestion',
            '--settings',
            JSON.stringify({ permissions: { ask: ['Bash', 'Write', 'Edit'] } }),
          ]
        : []),
      ...(prompt.deviceTask
        ? [
            '--setting-sources',
            '',
            '--strict-mcp-config',
            '--tools',
            'Read,Glob,Grep,Edit,Write,Bash,AskUserQuestion',
          ]
        : []),
      ...(review
        ? [
            '--safe-mode',
            '--no-session-persistence',
            '--tools',
            'Read,Grep,Glob',
            ...assistantOptions(true),
            ...(prompt.privateTask && prompt.reviewMrs
              ? ['--append-system-prompt', reviewPolicy(prompt)]
              : []),
          ]
        : []),
      ...(prompt.manualCompact ? ['--tools', '', '--strict-mcp-config'] : []),
      ...(schedule
        ? [
            '--allowedTools',
            allowedTool,
            '--append-system-prompt',
            '用户明确安排未来任务时用 ' +
              allowedTool +
              '，只操作当前会话，不用系统 crontab 或内置 CronCreate。',
          ]
        : []),
      ...(replay ? ['--replay-user-messages'] : []),
      ...(prompt.model ? ['--model', prompt.model] : []),
      ...(prompt.effort ? ['--effort', prompt.effort] : []),
      // EnterPlanMode runs inside the CLI and may never reach can_use_tool.
      ...(full ? ['--disallowedTools', 'EnterPlanMode'] : []),
      '--permission-mode',
      mode,
      '--permission-prompt-tool',
      'stdio',
      prompt.nativeId ? '--resume' : '--session-id',
      id,
    ],
    reusable() {
      if (started && replay && !manual && !uncertain && !pending && !activeTools.size && !background.size)
        return { id }
    },
    start(warm) {
      compact.watch(id)
      if (!warm) schedule?.init()
      else {
        started = true
        ch.phase?.('waiting')
        if (replay) ch.steering?.(insert)
      }
      ch.write({
        type: 'user',
        session_id: id,
        parent_tool_use_id: null,
        message: { role: 'user', content: claudeContent(prompt.text, prompt.images) },
      })
    },
    interrupt() {
      clearTimeout(settled)
      clearGap()
      control({ subtype: 'interrupt' })
    },
    receive(row) {
      if (row.session_id && row.session_id !== id) return ch.done('Claude 原生会话 ID 不匹配')
      if (row.type === 'control_response' && background.response(row)) return
      if (schedule?.receive(row)) return
      if (
        nextTurn &&
        ((row.type === 'system' && row.subtype === 'init') ||
          row.type === 'assistant' ||
          row.type === 'stream_event' ||
          row.type === 'result' ||
          (row.type === 'user' && row.isReplay))
      ) {
        clearGap()
      }
      if (
        row.type === 'user' &&
        row.isReplay &&
        pending &&
        row.uuid === pending.uuid &&
        row.session_id === id
      ) {
        const ack = pending
        pending = undefined
        ack.settle('accepted')
        return
      }
      if (
        row.type === 'system' &&
        !row.isMeta &&
        !row.isReplay &&
        !row.isSidechain &&
        (started || row.session_id === id) &&
        [
          'background_tasks_changed',
          'task_started',
          'task_updated',
          'task_progress',
          'task_notification',
        ].includes(str(row.subtype))
      ) {
        if (row.subtype === 'task_started' && !str(row.task_id)) uncertain = true
        background.receive(row)
        if (background.size) {
          clearGap()
          clearTimeout(settled)
          if (waiting) {
            clearTimeout(waiting)
            waiting = undefined
            key = ''
            content = false
            message = ''
            block = -1
            held = true
            ch.phase?.('background')
          }
        } else if (held) {
          // Claude may start its own continuation after the last notification.
          // Only allow settling when its live set is empty and no new turn started.
          clearTimeout(settled)
          if (pending) awaitNextTurn()
          else settled = setTimeout(finishUsage, 1800).unref()
        }
        return
      }
      if (
        held &&
        !row.parent_tool_use_id &&
        !row.parent_agent_id &&
        !row.isSidechain &&
        ((row.type === 'system' && row.subtype === 'init') ||
          row.type === 'assistant' ||
          row.type === 'stream_event' ||
          row.type === 'result' ||
          row.type === 'control_request')
      ) {
        clearTimeout(settled)
        held = false
      }
      if (waiting) {
        const response = obj(row.response)
        if (row.type === 'control_response' && response.request_id === statsId) {
          clearTimeout(waiting)
          if (response.subtype === 'success') ch.usage(claudeContext(obj(response.response)))
          ch.done()
        }
        return
      }
      if (row.type === 'control_request') return permission(str(row.request_id), obj(row.request))
      if (row.type === 'control_cancel_request') return ch.withdraw(str(row.request_id))
      // A manual /compact can begin before the CLI emits init.
      if (
        row.type === 'system' &&
        !row.isMeta &&
        !row.isReplay &&
        !row.parent_tool_use_id &&
        !row.parent_agent_id &&
        !row.isSidechain &&
        (started || row.session_id === id)
      ) {
        if (row.permissionMode && row.permissionMode !== mode) uncertain = true
        if (row.permissionMode && (row.subtype === 'init' || row.subtype === 'status')) {
          const current = str(row.permissionMode)
          ch.permissionMode?.(
            current === 'bypassPermissions'
              ? 'full-access'
              : ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk'].includes(current)
                ? current
                : 'unknown',
          )
        }
        compact.status(row)
        if (compact.running) clearGap()
      }
      if (row.type === 'system' && row.subtype === 'init') {
        if (row.session_id !== id) return ch.done('Claude 原生会话 ID 不匹配')
        if (!started) ch.native(id)
        initialModel = str(row.model)
        started = true
        if (!compact.running) ch.phase?.('waiting')
        if (replay) ch.steering?.(insert)
      }
      if (row.type === 'result') {
        if (!started || row.is_error || row.subtype !== 'success')
          return ch.done('Claude 未能完成对话，请检查登录、权限或原生会话')
        if (executing.size) {
          executing.clear()
          ch.executing?.(0)
        }
        const text = str(row.result)
        // /compact legitimately returns a zero-turn result after the boundary.
        if (manual && compact.completed && row.num_turns === 0 && !text) return ch.done()
        // On resume a restored background task notification emits a successful
        // zero-turn result before the init for the actual user message.
        if (!content && !key && !text && row.num_turns === 0 && !row.terminal_reason) {
          if (!background.size) return awaitNextTurn()
          held = true
          ch.phase?.('background')
          return
        }
        if (key || (!content && text)) ch.finish(key || randomUUID(), text || undefined)
        if (!background.size && !content && !key && !text && !obj(row.usage).output_tokens)
          return ch.done('Claude 未返回有效回复，请核对原生会话后再继续')
        const usage = meter.result(obj(row.usage))
        if (typeof row.total_cost_usd === 'number' && row.total_cost_usd > 0) usage.usd = row.total_cost_usd
        const models = obj(row.modelUsage)
        // modelUsage can also contain subagents. A proxy may report a different route
        // in the streamed message than the model ID accepted by the CLI.
        const ids = Object.keys(models)
        const reported =
          ids.length === 1
            ? ids[0]
            : (ids.find((id) => id === initialModel) ?? ids.find((id) => id === model))
        if (reported && modelPattern.test(reported) && !credential.test(reported)) {
          usage.claudeModel = { requested: prompt.model ?? '', id: reported }
        }
        const current = obj(reported ? models[reported] : undefined)
        const limit = current.contextWindow
        if (typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0) usage.limit = limit
        if (row.usage) ch.usage(usage)
        if (pending && !background.size) {
          key = ''
          content = false
          message = ''
          block = -1
          return awaitNextTurn()
        }
        if (background.size) {
          held = true
          key = ''
          content = false
          message = ''
          block = -1
          ch.phase?.('background')
          return
        }
        if (!row.usage) {
          ch.steering?.()
          return ch.done()
        }
        finishUsage()
        return
      }
      if (!started || row.isMeta || row.isCompactSummary || row.isReplay) return
      const child = !!(row.parent_tool_use_id || row.isSidechain || row.parent_agent_id)
      if (row.type === 'user' || row.type === 'assistant') {
        const parts = obj(row.message).content
        if (Array.isArray(parts))
          for (const part of parts.map(obj)) {
            if (child && row.type === 'assistant' && part.type === 'text')
              background.answer(str(row.parent_tool_use_id), str(part.text))
            if (part.type === 'tool_use' && row.type === 'assistant') {
              if (!str(part.id) || str(part.id).length > 512) uncertain = true
              if (!child) {
                content = true
                if (str(part.id)) activeTools.add(str(part.id))
                if (
                  str(part.id) &&
                  str(part.id).length <= 512 &&
                  ['Bash', 'PowerShell', 'Agent', 'Task', 'TaskOutput'].includes(str(part.name))
                ) {
                  const timeout = obj(part.input).timeout
                  executing.set(
                    str(part.id),
                    part.name === 'Bash' &&
                      typeof timeout === 'number' &&
                      Number.isSafeInteger(timeout) &&
                      timeout > 0
                      ? timeout
                      : undefined,
                  )
                  clearGap()
                  reportExecution()
                }
                ch.phase?.('tool')
              }
              if (child && str(part.id) && str(row.parent_tool_use_id))
                parents.set(str(part.id), str(row.parent_tool_use_id))
              ch.step(str(part.id), { name: str(part.name), input: part.input, child })
            } else if (part.type === 'tool_result' && row.type === 'user') {
              parents.delete(str(part.tool_use_id))
              ch.step(str(part.tool_use_id), {
                output: toolText(part.content),
                child,
                status: part.is_error ? 'failed' : 'completed',
              })
              if (!child) endExecution(str(part.tool_use_id))
              if (!child && activeTools.delete(str(part.tool_use_id)) && !activeTools.size)
                ch.phase?.('waiting')
            }
          }
      }
      if (ch.activity && row.type === 'stream_event') {
        const event = obj(row.event)
        const delta = obj(event.delta)
        if (
          event.type === 'content_block_delta' &&
          ((delta.type === 'thinking_delta' && str(delta.thinking).trim()) ||
            (delta.type === 'input_json_delta' && str(delta.partial_json).trim()) ||
            (child && delta.type === 'text_delta' && str(delta.text).trim()))
        )
          ch.activity()
      }
      if (child) return
      // Forward only known phase labels. Never copy thinking, partial JSON or provider errors.
      if (row.type === 'system') {
        if (row.subtype === 'thinking_tokens') ch.phase?.('thinking')
      }
      if (row.type === 'tool_progress' && activeTools.has(str(row.tool_use_id))) ch.phase?.('tool')
      if (row.type === 'stream_event') {
        const event = obj(row.event)
        if (event.type === 'message_start') {
          compact.resumed()
          const m = obj(event.message)
          model = str(m.model) || model
          meter.start(obj(m.usage))
          message = m.role === 'assistant' ? str(m.id) : ''
          if (message) ch.phase?.('responding')
          block = -1
        }
        if (event.type === 'content_block_start' && message) {
          const type = obj(event.content_block).type
          if (type === 'thinking' || type === 'redacted_thinking') ch.phase?.('thinking')
          if (type === 'tool_use') ch.phase?.('preparing')
          if (type === 'text' && typeof event.index === 'number') {
            ch.phase?.('responding')
            if (key) ch.finish(key)
            block = event.index
            key = message + ':' + block
          }
        }
        if (event.type === 'message_delta' && event.usage) ch.usage(meter.delta(obj(event.usage)))
        const delta = obj(event.delta)
        if (
          key &&
          event.type === 'content_block_delta' &&
          event.index === block &&
          delta.type === 'text_delta'
        )
          ch.delta(key, str(delta.text))
      }
      if (row.type === 'assistant') {
        const m = obj(row.message)
        if (!Array.isArray(m.content)) return
        for (const part of m.content.map(obj)) {
          if (part.type === 'text' && str(part.text)) {
            content = true
            ch.finish(key && message === m.id ? key : randomUUID(), str(part.text))
            key = ''
          }
        }
      }
    },
  }
}
