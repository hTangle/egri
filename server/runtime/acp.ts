import { Foreground, nativeTimeout, requestTimeout } from './native-work.ts'
import { OpenCodeJobs } from './opencode-background.ts'
import { acpTodos, reportPlan } from './todos.ts'
import { PiReply } from './pi/reply.ts'
import { piTool, type PiGuard } from './pi/bridge.ts'
import { steerRpc } from './steering.ts'
import { acpQuestion } from './acp-questions.ts'
import { acpContext, acpUsage } from './usage.ts'
import { toolText } from './steps.ts'
import { obj, str, rpc } from './protocol.ts'
import type { Adapter, Channel, Frame, Prompt } from './protocol.ts'

export function acp(
  prompt: Prompt,
  ch: Channel,
  { name, args }: NonNullable<Prompt['plugin']>,
  guard?: PiGuard,
): Adapter {
  const { send, reply, unsupported } = rpc(ch)
  const steer = steerRpc(ch)
  let supportsSteering = false
  let image = false
  let restorable = false
  let denied = false
  let jobs: OpenCodeJobs | undefined
  const foreground = new Foreground(ch)
  const todos = acpTodos(ch)
  let prompted = false
  let emitted = false
  let since = 0
  let cancelling = false
  const pending = new Map<string, unknown>()
  const piReply = guard ? new PiReply() : undefined
  let toolSeen = false
  function meter(result: Frame) {
    const usage = guard ? guard.usage() : result.usage ? acpUsage(obj(result.usage)) : undefined
    if (!usage) return
    if (usage.input !== undefined && usage.output !== undefined) ch.pluginStatus?.({ metered: true })
    if (cancelling) ch.finalUsage?.(usage)
    else ch.usage(usage)
  }
  const settings: { category: string; value: string }[] = []
  if (prompt.permission === 'plan' || prompt.permission === 'build')
    settings.push({ category: 'mode', value: prompt.permission })
  if (prompt.model) settings.push({ category: 'model', value: prompt.model })
  let configured = 0
  function configure(r: Frame, verify: boolean) {
    const options = Array.isArray(r.configOptions) ? r.configOptions.map(obj) : []
    const find = (category: string) => options.find((o) => o.category === category || o.id === category)
    if (!verify) ch.pluginStatus?.({ model: !!find('model') })
    if (verify) configured++
    // ACP returns the complete current configuration. A model change can also change mode.
    if (
      configured > settings.length ||
      settings.slice(0, configured).some((s) => find(s.category)?.currentValue !== s.value)
    )
      return ch.done(`${name} 未确认所选模型或模式，已停止发送`)
    const next = settings[configured]
    if (next) {
      const option = find(next.category)
      if (!option || !str(option.id)) return ch.done(`当前 ${name} 版本没有提供该设置，已停止发送`)
      send(
        'session/set_config_option',
        { sessionId: session, configId: option.id, value: next.value },
        next.category === 'model' ? 5 : 4,
      )
      return
    }
    begin()
  }
  function begin() {
    if (prompted) return ch.done('重复的 ACP 会话响应，已停止发送')
    if (prompt.plugin?.profile === 'pi') {
      if (!guard?.verify(session))
        return ch.done('未确认 Pi 审批扩展已加载，未发送本轮消息。请检查 pi、pi-acp 和扩展配置。')
      ch.pluginStatus?.({ guarded: true })
    }
    since = Date.now()
    if (prompt.agent === 'opencode' && !prompt.plugin)
      jobs = new OpenCodeJobs(ch, session, prompt.directory, since)
    prompted = true
    ch.phase?.('waiting')
    send(
      'session/prompt',
      {
        sessionId: session,
        prompt: [
          { type: 'text', text: prompt.text },
          ...(prompt.images ?? []).map((img) => ({ type: 'image', mimeType: img.mime, data: img.data })),
        ],
      },
      3,
    )
    if (supportsSteering)
      ch.steering?.(({ text }, settle) => {
        steer.send(
          '_session/steering',
          { sessionId: session, prompt: [{ type: 'text', text }] },
          (result) =>
            result.outcome === 'injected'
              ? 'accepted'
              : result.outcome === 'promptRequired'
                ? 'rejected'
                : 'unknown',
          settle,
        )
      })
  }
  let session = '',
    key = '',
    n = 0
  function flush() {
    if (!key) return
    const part = key
    key = ''
    if (piReply) return piReply.finish(ch, part)
    ch.finish(part)
  }
  function permission(id: unknown, p: Frame) {
    const key = String(id)
    if ((typeof id !== 'string' && !Number.isSafeInteger(id)) || !key || pending.has(key))
      return ch.done('插件审批请求 ID 无效或重复，已停止执行')
    pending.set(key, id)
    const call = obj(p.toolCall)
    const options = Array.isArray(p.options) ? p.options.map(obj) : []
    const unique = (kind: string) => {
      const value = str(options.find((o) => o.kind === kind)?.optionId)
      return value && options.filter((o) => o.optionId === value).length === 1 ? value : undefined
    }
    const respond = (allow: boolean) => {
      if (!pending.delete(key)) return
      if (!allow) {
        denied = true
        if (prompted && session && p.sessionId === session) foreground.end(str(call.toolCallId))
      }
      const optionId = unique(allow ? 'allow_once' : 'reject_once')
      reply(id, { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } })
    }
    if (
      prompt.permission === 'read-only' ||
      !prompted ||
      !session ||
      p.sessionId !== session ||
      !unique('allow_once')
    )
      return respond(false)
    flush()
    const input = obj(call.rawInput)
    if (!Object.keys(input).length) return respond(false)
    const pi = guard ? piTool(input) : undefined
    if (guard && !pi) return respond(false)
    if (guard) meter({})
    ch.pluginStatus?.({ approval: true })
    ch.ask(
      key,
      pi?.toolName || str(call.name) || str(call.kind) || name,
      pi?.input ?? input,
      respond,
      pi?.toolCallId ?? str(call.toolCallId),
    )
  }
  return {
    args,
    dispose: () => jobs?.dispose(),
    checkJobs: () => jobs?.scan(),
    reusable: () =>
      restorable && prompted && !denied && !cancelling
        ? { id: session, steering: supportsSteering, image }
        : undefined,
    start(warm) {
      if (warm) {
        session = warm.id
        restorable = true
        image = !!warm.image
        supportsSteering = !!warm.steering
        if (prompt.images?.length && !image) return ch.done(`当前 ${name} 未声明支持图片，已停止发送。`)
        ch.native(session)
        return begin()
      }
      send(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
            ...(ch.question ? { elicitation: { form: {} } } : {}),
          },
        },
        1,
      )
    },
    interrupt() {
      if (!session || !prompted) return
      cancelling = true
      send('session/cancel', { sessionId: session })
      for (const id of pending.values()) reply(id, { outcome: { outcome: 'cancelled' } })
      pending.clear()
      return 'await-prompt'
    },
    receive(row) {
      if (steer.receive(row)) return
      const method = str(row.method),
        p = obj(row.params),
        r = obj(row.result)
      const updateInfo = obj(p.update)
      if (
        method === 'session/update' &&
        updateInfo.sessionUpdate === 'available_commands_update' &&
        (!session || p.sessionId === session) &&
        Array.isArray(updateInfo.availableCommands)
      )
        ch.commands?.(updateInfo.availableCommands.map((item) => str(obj(item).name)).filter(Boolean))
      if (method === '$/cancel_request' && p.requestId != null) {
        pending.delete(String(p.requestId))
        return ch.withdraw(String(p.requestId))
      }
      if (method === 'elicitation/create' && row.id != null)
        return !cancelling && prompted && session && p.sessionId === session
          ? acpQuestion(ch, String(row.id), p, (result) => {
              if (result.action === 'cancel') denied = true
              reply(row.id, result)
            })
          : reply(row.id, { action: 'cancel' })
      if (cancelling) {
        if (!method && row.id === 3) {
          meter(r)
          if (r.stopReason === 'cancelled') ch.pluginStatus?.({ cancelled: true })
          ch.done('任务已中断')
        } else if (method === 'session/request_permission' && row.id != null)
          reply(row.id, { outcome: { outcome: 'cancelled' } })
        return
      }
      if (method && row.id != null)
        return method === 'session/request_permission' ? permission(row.id, p) : unsupported(row.id)
      if (row.error)
        return ch.done(
          nativeTimeout(obj(row.error).message)
            ? requestTimeout
            : `${name} 请求失败，请检查模型、登录或原生会话`,
        )
      if (row.id === 1) {
        if (prompt.plugin && r.protocolVersion !== 1) return ch.done('插件未确认支持 ACP v1')
        if (prompt.plugin && !guard && obj(r.agentInfo).name === 'pi-acp')
          return ch.done('检测到 pi-acp，请在插件配置中设置 "profile": "pi" 后新建会话。未发送消息。')
        restorable = obj(r.agentCapabilities).loadSession === true
        image = obj(obj(r.agentCapabilities).promptCapabilities).image === true
        supportsSteering = [r, obj(r.agentCapabilities)].some(
          (value) => obj(obj(value._meta).steering).supported === true,
        )
        const version = str(obj(r.agentInfo).version)
        ch.pluginStatus?.({
          loadSession: restorable,
          image,
          guarded: false,
          model: false,
          version: /^v?\d+(?:\.\d+){1,3}(?:[-+][\w.-]{1,24})?$/.test(version) ? version : undefined,
        })
        ch.acpSteering?.(supportsSteering)
        if (prompt.images?.length && obj(obj(r.agentCapabilities).promptCapabilities).image !== true)
          return ch.done(`当前 ${name} 未声明支持图片，已停止发送。`)
        if (prompt.nativeId && !restorable) return ch.done(`此 ${name} 版本未声明支持恢复会话`)
        send(
          prompt.nativeId ? 'session/load' : 'session/new',
          {
            sessionId: prompt.nativeId,
            cwd: prompt.directory,
            mcpServers: prompt.mcp ? [{ ...prompt.mcp, env: [] }] : [],
          },
          2,
        )
      }
      if (row.id === 2) {
        session = prompt.nativeId || str(r.sessionId)
        if (!session || (r.sessionId && r.sessionId !== session)) return ch.done(`${name} 会话不匹配`)
        ch.native(session)
        return configure(r, false)
      }
      if (row.id === 4 || row.id === 5) return configure(r, true)
      if (row.id === 3) {
        foreground.clear()
        meter(r)
        if (
          !emitted &&
          !denied &&
          !cancelling &&
          r.stopReason === 'end_turn' &&
          /^\/[\p{L}\d_-]/u.test(prompt.text) &&
          ch.commandResult
        )
          return ch.commandResult(session, since)
        if (flush())
          return ch.done('模型只返回了工具调用文本，Pi 没有执行这段文本。请核对执行步骤，未自动重试。')
        if (piReply && !piReply.hasBody && !toolSeen && !denied && r.stopReason === 'end_turn')
          return ch.done('Pi 未返回正文或工具调用，未自动重试。')
        if (
          toolSeen &&
          r.stopReason === 'end_turn' &&
          jobs?.drain(() => {
            flush()
            ch.done()
          })
        )
          return
        return ch.done(
          r.stopReason === 'end_turn' || (denied && r.stopReason === 'cancelled')
            ? undefined
            : `${name} 已停止，未收到正常结束事件`,
        )
      }
      // session/load replays the full transcript before its response.
      if (!prompted || !session || method !== 'session/update' || p.sessionId !== session) return
      const update = obj(p.update)
      if (update.sessionUpdate === 'plan') return reportPlan(ch, update.entries)
      if (update.sessionUpdate === 'usage_update') return ch.usage(acpContext(update))
      if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
        const call = str(update.toolCallId)
        if (foreground.finished(call) && (update.status === 'pending' || update.status === 'in_progress'))
          return
        todos(update)
        toolSeen = true
        if (update.sessionUpdate === 'tool_call') flush()
        const raw = obj(update.rawOutput)
        const metadata = obj(raw.metadata)
        const background =
          update.status === 'completed' &&
          metadata.status === 'running' &&
          jobs?.launch(
            str(metadata.shellID ?? metadata.sessionID),
            str(update.toolCallId),
            metadata.shellID === undefined,
          )
        if (
          !background &&
          metadata.shellID === undefined &&
          metadata.sessionID === undefined &&
          update.status === 'completed' &&
          (metadata.status === 'running' || metadata.childSessionID || metadata.jobID)
        )
          jobs?.scan()
        const exitCode = metadata.exit
        const status =
          update.status === 'completed'
            ? typeof exitCode === 'number' && exitCode !== 0
              ? 'failed'
              : 'completed'
            : update.status === 'failed'
              ? 'failed'
              : update.status === 'pending' || update.status === 'in_progress'
                ? 'running'
                : undefined
        if (status === 'completed' || status === 'failed') ch.phase?.('waiting')
        if (jobs && call) {
          if (update.status === 'in_progress')
            foreground.start(
              call,
              update.kind === 'execute' || /^(shell|bash|powershell)$/i.test(str(update.name)),
            )
          else if (
            update.status === 'completed' ||
            update.status === 'failed' ||
            update.status === 'cancelled'
          )
            foreground.end(call)
        }
        ch.step(call, {
          activityOutput: str(raw.output) || undefined,
          nativeTimeout:
            status === 'failed' && nativeTimeout(raw.error ?? raw.output ?? toolText(update.content))
              ? true
              : undefined,
          name:
            str(update.name) ||
            (guard && update.kind === 'execute' ? 'bash' : '') ||
            (guard && ['write', 'read', 'edit', 'find', 'ls', 'grep'].includes(str(update.title))
              ? str(update.title)
              : '') ||
            str(update.kind) ||
            '工具',
          input: update.rawInput,
          exitCode,
          status: background ? 'running' : status,
          output: background
            ? undefined
            : (toolText(update.content) ?? toolText(update.rawOutput) ?? str(raw.output)),
        })
      }
      if (update.sessionUpdate === 'agent_thought_chunk' && str(obj(update.content).text).trim()) {
        ch.phase?.('thinking')
        ch.activity?.()
      }
      if (update.sessionUpdate !== 'agent_message_chunk') return
      const content = obj(update.content)
      const audience = obj(content.annotations).audience
      if (content.type !== 'text' || (Array.isArray(audience) && !audience.includes('user'))) return
      ch.phase?.('responding')
      const id = str(update.messageId)
      if (id && key && key !== id) flush()
      key ||= id || 'part-' + ++n
      emitted ||= !!str(content.text)
      if (piReply) piReply.delta(ch, key, str(content.text))
      else ch.delta(key, str(content.text))
    },
  }
}
