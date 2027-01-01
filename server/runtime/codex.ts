import { Foreground, nativeTimeout, requestTimeout } from './native-work.ts'
import { codexProvider } from '../integration-plugins.ts'
import { gatewayURL } from '../model-id.ts'
import { steerRpc } from './steering.ts'
import { codexQuestion } from './questions.ts'
import { imageUrl } from '../vision.ts'
import { CodexMeter } from './usage.ts'
import { CodexJobs } from './codex-background.ts'
import { reportPlan } from './todos.ts'
import { toolText } from './steps.ts'
import { obj, str, rpc } from './protocol.ts'
import type { Factory, Frame } from './protocol.ts'

// This local provider is selected only by Egri's private dispatch configuration.
// Never rewrite config.toml, reuse a ChatGPT login or retry via another provider.
export const gatewayArgs = [
  `model_provider="${codexProvider}"`,
  `model_providers.${codexProvider}.name="Egri Gateway"`,
  `model_providers.${codexProvider}.base_url="${gatewayURL}"`,
  `model_providers.${codexProvider}.wire_api="responses"`,
  `model_providers.${codexProvider}.requires_openai_auth=false`,
  `model_providers.${codexProvider}.stream_max_retries=0`,
  `model_providers.${codexProvider}.request_max_retries=0`,
  'model_reasoning_effort="medium"',
].flatMap((setting) => ['-c', setting])

export const codex: Factory = (prompt, ch) => {
  const { send, reply, unsupported } = rpc(ch)
  const steer = steerRpc(ch)
  function input({ text, images }: Pick<typeof prompt, 'text' | 'images'>) {
    return [{ type: 'text', text }, ...(images ?? []).map((img) => ({ type: 'image', url: imageUrl(img) }))]
  }
  let thread = '',
    turn = ''
  const full = prompt.permission === 'full-access'
  const readOnly = prompt.permission === 'read-only'
  const sandbox = full
    ? 'danger-full-access'
    : readOnly || prompt.continuation
      ? 'read-only'
      : 'workspace-write'
  const approvalPolicy = full || readOnly ? 'never' : 'untrusted'
  const meter = new CodexMeter()
  const skill =
    !prompt.privateTask && /^\$([\p{L}\p{N}_][\p{L}\p{N}_.:-]{0,119})(?=\s|$)/u.exec(prompt.text)?.[1]
  function begin() {
    ch.native(thread)
    ch.phase?.('waiting')
    if (skill) return send('skills/list', { cwds: [prompt.directory], forceReload: true }, 6)
    startTurn()
  }
  function startTurn(binding?: { name: string; path: string }) {
    send(
      'turn/start',
      {
        threadId: thread,
        model: prompt.model,
        effort: prompt.effort,
        input: [...input(prompt), ...(binding ? [{ type: 'skill', ...binding }] : [])],
      },
      3,
    )
  }
  const foreground = new Foreground(ch)
  const jobs = new CodexJobs(ch, (id) => foreground.end(id))
  const files = new Map<string, unknown>()
  const active = (p: Frame) => !!thread && p.threadId === thread && !!turn && p.turnId === turn
  function request(id: unknown, method: string, p: Frame) {
    if (method === 'mcpServer/elicitation/request') {
      const meta = obj(p._meta),
        schema = obj(p.requestedSchema)
      const respond = (allow: boolean) =>
        reply(id, { action: allow ? 'accept' : 'decline', content: allow ? {} : null })
      // Only a one-shot tool confirmation. Never approve URL, credential, form or persistent grants.
      if (
        readOnly ||
        prompt.privateTask ||
        !active(p) ||
        p.mode !== 'form' ||
        meta.codex_approval_kind !== 'mcp_tool_call' ||
        !str(meta.tool_name) ||
        !str(p.serverName) ||
        schema.type !== 'object' ||
        !schema.properties ||
        obj(schema.properties) !== schema.properties ||
        Object.keys(obj(schema.properties)).length ||
        (schema.required !== undefined &&
          (!Array.isArray(schema.required) || schema.required.length > 0)) ||
        !meta.tool_params ||
        meta.tool_params !== obj(meta.tool_params)
      )
        return respond(false)
      return ch.ask(
        String(id),
        'MCP · ' + p.serverName + ' / ' + meta.tool_name,
        obj(meta.tool_params),
        respond,
      )
    }
    if (method === 'item/tool/requestUserInput')
      return active(p)
        ? codexQuestion(ch, String(id), p, (result) => reply(id, result))
        : reply(id, { answers: {} })
    if (method === 'item/permissions/requestApproval') return reply(id, { permissions: {}, scope: 'turn' })
    const command = method === 'item/commandExecution/requestApproval'
    if (!command && method !== 'item/fileChange/requestApproval') return unsupported(id)
    const respond = (allow: boolean) => {
      if (!allow && active(p)) {
        foreground.end(str(p.itemId))
        if (command) jobs.remove(str(p.itemId))
      }
      reply(id, { decision: allow ? 'accept' : 'decline' })
    }
    if (readOnly || (Array.isArray(p.availableDecisions) && !p.availableDecisions.includes('accept')))
      return respond(false)
    const child =
      command && !prompt.privateTask && p.cwd === prompt.directory && !active(p)
        ? jobs.approval(p, String(id))
        : undefined
    if (!active(p) && !child) return respond(false)
    const changes = files.get(str(p.itemId))
    if (command ? !str(p.command) : !Array.isArray(changes) || !changes.length) return respond(false)
    const args = command
      ? {
          command: p.command,
          cwd: p.cwd,
          reason: p.reason,
          additionalPermissions: p.additionalPermissions,
          networkApprovalContext: p.networkApprovalContext,
        }
      : { changes, reason: p.reason, grantRoot: p.grantRoot }
    ch.ask(
      String(id),
      command ? 'Bash' : '文件变更',
      args,
      respond,
      child?.call ?? str(p.itemId),
      child ? { child: true, parent: child.parent } : str(p.reason) ? { reason: 'argument' } : undefined,
    )
  }
  return {
    args: [
      'app-server',
      ...(prompt.codexGateway ? gatewayArgs : []),
      ...(prompt.reviewWork || prompt.continuation ? ['-c', 'features.multi_agent=false'] : []),
      ...(prompt.continuation || (prompt.privateTask && (readOnly || prompt.deviceTask))
        ? ['-c', 'mcp_servers={}']
        : []),
      ...(ch.question ? ['-c', 'features.default_mode_request_user_input=true'] : []),
      ...(prompt.mcp
        ? [
            '-c',
            'mcp_servers.' + prompt.mcp.name + '.command=' + JSON.stringify(prompt.mcp.command),
            '-c',
            'mcp_servers.' + prompt.mcp.name + '.args=' + JSON.stringify(prompt.mcp.args),
            '-c',
            'mcp_servers.' + prompt.mcp.name + '.tools.egri_schedule.approval_mode="approve"',
          ]
        : []),
    ],
    dispose: () => jobs.dispose(),
    reusable: () => (thread && turn ? { id: thread } : undefined),
    start(warm) {
      if (warm) {
        thread = warm.id
        return begin()
      }
      send(
        'initialize',
        { clientInfo: { name: 'egri', version: '0.4.0' }, capabilities: { experimentalApi: false } },
        1,
      )
    },
    interrupt() {
      if (turn) send('turn/interrupt', { threadId: thread, turnId: turn }, 4)
    },
    receive(row) {
      if (steer.receive(row) || jobs.response(row, thread)) return
      const method = str(row.method),
        p = obj(row.params),
        r = obj(row.result)
      if (method && row.id != null) return request(row.id, method, p)
      if (row.error)
        return ch.done(
          nativeTimeout(obj(row.error).message)
            ? requestTimeout
            : 'Codex 请求失败，请检查 CLI 版本、登录或原生会话',
        )
      if (row.id === 1) {
        send('initialized', {})
        send(
          prompt.nativeId ? 'thread/resume' : 'thread/start',
          {
            cwd: prompt.directory,
            threadId: prompt.nativeId,
            ...(prompt.reviewMrs || prompt.reviewWork ? { ephemeral: true } : {}),
            model: prompt.model,
            approvalPolicy,
            approvalsReviewer: 'user',
            sandbox,
          },
          2,
        )
      }
      if (row.id === 2) {
        thread = str(obj(r.thread).id)
        if (
          !thread ||
          (prompt.nativeId && thread !== prompt.nativeId) ||
          (r.cwd && r.cwd !== prompt.directory)
        )
          return ch.done('Codex 线程或项目不匹配')
        const policy = str(obj(r.sandbox).type)
        if (
          policy !==
            (full ? 'dangerFullAccess' : readOnly || prompt.continuation ? 'readOnly' : 'workspaceWrite') ||
          r.approvalPolicy !== approvalPolicy
        )
          return ch.done('Codex 未采用所选权限，已停止发送。请检查本机策略。')
        if (prompt.model && r.model !== prompt.model)
          return ch.done('Codex 未采用所选模型，请检查模型 ID 或账号权限')
        if (prompt.codexGateway && r.modelProvider !== codexProvider)
          return ch.done('Codex 未确认使用本机 Gateway，已停止发送。')
        begin()
      }
      if (row.id === 6 && skill && thread && !turn) {
        // Bind the path resolved by this very app-server, never a path supplied by the browser.
        const entry = Array.isArray(r.data)
          ? r.data.map(obj).find((e) => e.cwd === prompt.directory)
          : undefined
        const matches = Array.isArray(entry?.skills)
          ? entry.skills.map(obj).filter((i) => i.name === skill)
          : []
        const item = matches.find((i) => i.enabled !== false && str(i.path))
        if (matches.length && !item) return ch.done('该 Codex 技能已停用，请刷新扩展。')
        return startTurn(item ? { name: skill, path: str(item.path) } : undefined)
      }
      if (row.id === 3) {
        const id = str(obj(r.turn).id)
        if (!id || (turn && id !== turn)) return ch.done('Codex 轮次不匹配')
        turn = id
        ch.steering?.((more, settle) => {
          steer.send(
            'turn/steer',
            { threadId: thread, expectedTurnId: id, input: input(more) },
            (result) => (result.turnId === id ? 'accepted' : 'unknown'),
            settle,
          )
        })
      }
      if (!thread || p.threadId !== thread) return jobs.child(method, p)
      const t = obj(p.turn)
      if (method === 'turn/started' && !turn) turn = str(t.id)
      if (method === 'turn/completed' && turn && t.id === turn) {
        foreground.clear()
        if (t.status === 'completed') return jobs.drain()
        const diagnostic = str(obj(t.error).message)
        if (nativeTimeout(diagnostic)) return jobs.drain(requestTimeout)
        if (/model.{0,150}(not supported|unavailable|not found)|invalid_model/i.test(diagnostic))
          return jobs.drain('Codex 当前账号不支持所选模型，请在会话里切换模型。')
        if (/usage limit|quota|rate limit|\b429\b/i.test(diagnostic))
          return jobs.drain('Codex 已达到使用额度或请求频率限制，请核对账号状态。')
        return jobs.drain('Codex 任务未正常完成')
      }
      if (method === 'serverRequest/resolved') return ch.withdraw(String(p.requestId))
      if (!active(p)) return
      if (method === 'turn/plan/updated') return reportPlan(ch, p.plan)
      if (method === 'thread/tokenUsage/updated') {
        const usage = meter.update(obj(p.tokenUsage))
        if (usage) ch.usage(usage)
        return
      }
      const item = obj(p.item)
      const key = str(item.id) || str(p.itemId)
      if (!key || (method === 'item/started' && foreground.finished(key))) return

      if (method === 'item/started' && (item.type === 'agentMessage' || item.type === 'reasoning'))
        jobs.promote()
      if (method === 'item/commandExecution/outputDelta') jobs.command(key)?.append(str(p.delta))
      if (method === 'item/completed' && item.type === 'collabAgentToolCall') jobs.collab(thread, item)
      if (
        (method === 'item/reasoning/summaryTextDelta' ||
          method === 'item/reasoning/textDelta' ||
          method === 'item/commandExecution/outputDelta' ||
          method === 'item/fileChange/outputDelta') &&
        str(p.delta).trim()
      )
        ch.activity?.()
      if (method === 'item/agentMessage/delta') {
        ch.phase?.('responding')
        ch.delta(key, str(p.delta))
      }
      if (method === 'item/started' && item.type === 'reasoning') ch.phase?.('thinking')
      if (method === 'item/completed' && item.type === 'agentMessage') ch.finish(key, str(item.text))
      if (method === 'item/started' || method === 'item/completed') {
        if (item.type === 'fileChange') files.set(key, item.changes)
        const completed = method === 'item/completed'
        const status = !completed
          ? 'running'
          : item.status === 'declined'
            ? 'denied'
            : item.status === 'failed' ||
                !!item.error ||
                (typeof item.exitCode === 'number' && item.exitCode !== 0)
              ? 'failed'
              : item.status === 'interrupted'
                ? 'interrupted'
                : 'completed'
        if (completed) {
          foreground.end(key)
          if (item.type !== 'agentMessage') ch.phase?.('waiting')
        } else if (
          [
            'commandExecution',
            'fileChange',
            'webSearch',
            'mcpToolCall',
            'dynamicToolCall',
            'collabAgentToolCall',
          ].includes(str(item.type))
        )
          foreground.start(key, item.type === 'commandExecution')
        const meta = {
          status,
          durationMs: item.durationMs,
          nativeTimeout:
            status === 'failed' && nativeTimeout(obj(item.error).message ?? item.aggregatedOutput)
              ? true
              : undefined,
        } as const
        switch (item.type) {
          case 'commandExecution':
            if (!completed) jobs.start(key)
            ch.step(key, {
              ...meta,
              name: 'Bash',
              input: { command: item.command, cwd: item.cwd },
              output: item.aggregatedOutput ?? jobs.command(key)?.output,
              exitCode: item.exitCode,
            })
            if (completed) jobs.remove(key)
            break
          case 'fileChange':
            ch.step(key, { ...meta, name: '文件变更', input: item.changes })
            break
          case 'webSearch':
            ch.step(key, { ...meta, name: '搜索', input: item.query, output: item.action })
            break
          case 'mcpToolCall':
            ch.step(key, {
              ...meta,
              name: 'MCP · ' + str(item.tool),
              input: item.arguments,
              output:
                toolText(obj(item.result).content) ??
                obj(item.result).structuredContent ??
                obj(item.error).message,
            })
            break
          case 'dynamicToolCall':
            ch.step(key, {
              ...meta,
              name: str(item.tool) || '工具',
              input: item.arguments,
              output: toolText(item.contentItems),
              status: item.success === false ? 'failed' : status,
            })
        }
      }
      if (method === 'item/completed') files.delete(key)
    },
  }
}
