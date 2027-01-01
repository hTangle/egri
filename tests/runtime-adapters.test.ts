import { test } from 'node:test'
import { nativeDefaults } from '../timeouts.ts'
import assert from 'node:assert/strict'
import { claude } from '../server/runtime/claude.ts'
import { codex } from '../server/runtime/codex.ts'
import { opencode } from '../server/runtime/opencode.ts'
import { Turn } from '../server/runtime/turn.ts'
import { obj } from '../server/runtime/protocol.ts'
import type { NativeAgent, Frame, Prompt } from '../server/runtime/protocol.ts'
import type { RemoteMessage } from '../shared.ts'
import { applyTodos, type Todo } from '../server/runtime/todos.ts'

function driver(
  agent: NativeAgent,
  nativeId?: string,
  settings: Pick<Prompt, 'model' | 'effort' | 'permission' | 'images' | 'nativeTiming' | 'continuation'> & {
    text?: string
  } = {},
) {
  const saved: RemoteMessage[] = [],
    events: RemoteMessage[] = [],
    written: Frame[] = []
  const ids: string[] = [],
    ends: (string | undefined)[] = []
  const turn = new Turn({
    native: (id) => ids.push(id),
    event: (m) => {
      if (m) events.push(m)
    },
    save: (m) => saved.push(m),
  })
  let todos: Todo[] = []
  turn.output.todos = (change) => {
    todos = applyTodos(todos, change)
  }
  const adapter = { claude, codex, opencode }[agent](
    { agent, directory: '/project', text: 'hi', nativeId, ...settings },
    {
      ...turn.output,
      write: (f) => written.push(f),
      done: (e) => {
        ends.push(e)
        turn.close()
      },
    },
  )
  adapter.start()
  return { turn, saved, events, written, ids, ends, todos: () => todos, ...adapter }
}

test('Codex 只采用当前线程和轮次的结构化计划，空计划清除进度', () => {
  const d = driver('codex', 'thread')
  d.receive({ id: 1, result: {} })
  d.receive({
    id: 2,
    result: {
      thread: { id: 'thread' },
      cwd: '/project',
      sandbox: { type: 'workspaceWrite' },
      approvalPolicy: 'untrusted',
    },
  })
  d.receive({ id: 3, result: { turn: { id: 'turn' } } })
  const plan = (plan: unknown, threadId = 'thread', turnId = 'turn') =>
    d.receive({ method: 'turn/plan/updated', params: { plan, threadId, turnId, explanation: 'hidden' } })
  plan([
    { step: '读取', status: 'completed' },
    { step: '验证', status: 'inProgress' },
  ])
  plan([], 'child')
  plan([], 'thread', 'old')
  plan([{ step: '', status: 'bad' }])
  assert.deepEqual(d.todos(), [
    { content: '读取', status: 'completed' },
    { content: '验证', status: 'in_progress' },
  ])
  plan([])
  assert.deepEqual(d.todos(), [])
  d.turn.close()
})

test('OpenCode 接收 ACP 计划，忽略历史与其他会话，隐藏敏感内容', () => {
  const d = driver('opencode', 's')
  const plan = (content: string, sessionId = 's') =>
    d.receive({
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'plan',
          entries: [{ content, status: 'pending', priority: 'high' }],
        },
      },
    })
  d.receive({ id: 1, result: { agentCapabilities: { loadSession: true } } })
  plan('历史')
  d.receive({ id: 2, result: {} })
  plan('其他', 'other')
  assert.deepEqual(d.todos(), [])
  plan('准备部署')
  assert.deepEqual(d.todos(), [{ content: '准备部署', status: 'pending' }])
  plan('token=PRIVATE_VALUE')
  assert.doesNotMatch(JSON.stringify(d.todos()), /PRIVATE_VALUE/)
  const tool = (update: Frame) =>
    d.receive({
      method: 'session/update',
      params: { sessionId: 's', update },
    })
  const todos = [{ content: '校验结果', status: 'completed' }]
  tool({
    sessionUpdate: 'tool_call',
    toolCallId: 'a',
    title: 'todowrite',
    status: 'in_progress',
    rawInput: { todos },
  })
  assert.notDeepEqual(d.todos(), todos)
  tool({ sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'completed' })
  assert.deepEqual(d.todos(), todos)
  tool({
    sessionUpdate: 'tool_call',
    toolCallId: 'b',
    name: 'todowrite',
    status: 'failed',
    rawInput: { todos: [] },
  })
  assert.deepEqual(d.todos(), todos)
  d.turn.close()
})

test('Claude 主会话按成功回执更新 TodoWrite 和 Tasks，失败、回放和子任务不覆盖', () => {
  const d = driver('claude', 'original')
  d.receive({ type: 'system', subtype: 'init', session_id: 'original' })
  const invoke = (name: string, input: Frame, result: Frame, flags: Frame = {}, error = false) => {
    const use = { type: 'tool_use', id: name, name, input }
    const reply = { type: 'tool_result', tool_use_id: name, is_error: error }
    d.receive({ type: 'assistant', message: { content: [use] }, ...flags })
    d.receive({ type: 'user', message: { content: [reply] }, tool_use_result: result, ...flags })
  }
  invoke('TodoWrite', { todos: [] }, { newTodos: [{ content: '编写测试', status: 'in_progress' }] })
  for (const flags of [{ parent_tool_use_id: 'child' }, { isReplay: true }])
    invoke('TodoWrite', { todos: [] }, {}, flags)
  invoke('TodoWrite', { todos: [] }, {}, {}, true)
  assert.deepEqual(d.todos(), [{ content: '编写测试', status: 'in_progress' }])
  invoke('TaskCreate', { subject: '初稿' }, { task: { id: '7', subject: '审查' } })
  invoke('TaskUpdate', { taskId: '7', status: 'completed' }, { success: false })
  assert.deepEqual(d.todos(), [{ id: '7', content: '审查', status: 'pending' }])
  invoke('TaskUpdate', { taskId: '7', status: 'in_progress' }, { success: true })
  assert.equal(d.todos()[0].status, 'in_progress')
  invoke('TaskList', {}, { tasks: [{ id: '7', subject: '审查', status: 'completed' }] })
  assert.equal(d.todos()[0].status, 'completed')
  invoke('TaskUpdate', { taskId: '7', status: 'deleted' }, { success: true })
  assert.deepEqual(d.todos(), [])
  d.turn.close()
})

test('Claude 只上报主轮次的阶段，准备参数和重试不生成步骤，并行工具全部返回后才进入等待', () => {
  const d = driver('claude', 'original')
  const phase = () => d.turn.progress.phase
  const system = (subtype: string, fields: Frame) => d.receive({ type: 'system', subtype, ...fields })
  const event = (event: Frame) => d.receive({ type: 'stream_event', event })
  assert.equal(phase(), 'starting')
  system('init', { session_id: 'original' })
  assert.equal(phase(), 'waiting')
  system('api_retry', { error_status: 429, error: 'rate_limit' })
  assert.equal(phase(), 'throttled')
  system('api_retry', { error_status: 503, error: 'server_error' })
  assert.equal(phase(), 'retrying')
  system('status', { status: 'compacting' })
  assert.equal(phase(), 'compacting')
  system('status', { status: 'requesting' })
  assert.equal(phase(), 'waiting')
  event({ type: 'message_start', message: { role: 'assistant', id: 'm' } })
  assert.equal(phase(), 'responding')
  event({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: 'private' } })
  assert.equal(phase(), 'thinking')
  system('api_retry', { parent_tool_use_id: 'child', error_status: 429 })
  assert.equal(phase(), 'thinking')
  event({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', name: 'Read' } })
  assert.equal(phase(), 'preparing')
  assert.equal(d.turn.progress.steps, 0)
  assert.deepEqual([...d.events, ...d.saved], [])
  const content = ['a', 'b'].map((id) => ({ type: 'tool_use', name: 'Read', id }))
  d.receive({ type: 'assistant', message: { content } })
  assert.equal(d.turn.progress.steps, 2)
  for (const id of ['a', 'b']) {
    assert.equal(phase(), 'tool')
    d.receive({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id }] } })
  }
  assert.equal(phase(), 'waiting')
  assert.equal(d.turn.progress.steps, 2)
  assert.ok(!JSON.stringify([d.turn.progress, d.events, d.saved]).includes('private'))
  d.turn.close()
})

test('Claude Full Access 隐藏进入计划工具，保留其他审批，只采纳主会话的原生权限事件', () => {
  const d = driver('claude', 'original', { permission: 'full-access' })
  assert.equal(d.args[d.args.indexOf('--disallowedTools') + 1], 'EnterPlanMode')
  const system = { type: 'system', session_id: 'original' }
  d.receive({ ...system, subtype: 'init', permissionMode: 'bypassPermissions' })
  const status = { ...system, subtype: 'status', permissionMode: 'plan' }
  for (const attrs of [
    { isReplay: true },
    { isSidechain: true },
    { parent_agent_id: 'a' },
    { parent_tool_use_id: 'b' },
    { isMeta: true },
    { subtype: 'task_progress' },
  ])
    d.receive({ ...status, ...attrs })
  assert.equal(d.turn.reportedPermission, 'full-access')
  const request = { subtype: 'can_use_tool', tool_name: 'EnterPlanMode', input: { reason: 'plan' } }
  d.receive({ type: 'control_request', request_id: 'enter', request })
  assert.equal(obj(obj(d.written.at(-1)?.response).response).behavior, 'deny')
  assert.equal(d.turn.approvals.length, 0)
  d.receive({
    type: 'control_request',
    request_id: 'other',
    request: { ...request, tool_name: 'Bash', input: { command: 'pwd' } },
  })
  assert.equal(d.turn.approvals[0].tool, 'Bash')
  d.turn.decide(d.turn.approvals[0].id, false)
  d.receive(status)
  assert.equal(d.turn.reportedPermission, 'plan')
  d.receive({ ...status, permissionMode: 'futureMode' })
  assert.equal(d.turn.reportedPermission, 'unknown')
  d.turn.close()
})

test('Claude 计划退出需人工决策，批准原样回传，拒绝不切换，实际权限等待原生确认', () => {
  const d = driver('claude', 'original', { permission: 'plan' })
  assert.ok(!d.args.includes('--disallowedTools'))
  d.receive({ type: 'system', session_id: 'original', subtype: 'init', permissionMode: 'plan' })
  const request = {
    subtype: 'can_use_tool',
    tool_name: 'ExitPlanMode',
    permission_suggestions: [{ type: 'setMode' }],
  }
  const ask = (request_id: string, input: unknown) =>
    d.receive({ type: 'control_request', request_id, request: { ...request, input } })
  ask('invalid', null)
  assert.equal(obj(obj(d.written.at(-1)?.response).response).behavior, 'deny')
  ask('empty', {})
  const old = d.turn.approvals[0].id
  d.turn.decide(old, false)
  assert.equal(obj(obj(d.written.at(-1)?.response).response).behavior, 'deny')
  assert.throws(() => d.turn.decide(old, true))
  const plan = {
    plan: '先运行测试',
    planFilePath: '/project/test.md',
    allowedPrompts: [{ tool: 'Bash', prompt: 'run tests' }],
  }
  ask('exit', plan)
  const card = d.turn.approvals[0]
  assert.match(card.hint!, /退出计划模式/)
  assert.deepEqual(JSON.parse(card.args), plan)
  d.turn.decide(card.id, true)
  assert.deepEqual(obj(d.written.at(-1)?.response).response, { behavior: 'allow', updatedInput: plan })
  assert.equal(d.turn.reportedPermission, 'plan')
  d.receive({ type: 'system', subtype: 'status', status: null, permissionMode: 'default' })
  assert.equal(d.turn.reportedPermission, 'default')
  d.turn.close()
})

test('Claude 续接只合并主回复，审批可撤销，单次批准原样回传参数', () => {
  const d = driver('claude', 'original')
  assert.deepEqual(d.args.slice(-2), ['--resume', 'original'])
  d.receive({ type: 'system', subtype: 'init', session_id: 'original' })
  const event = (event: Frame) => d.receive({ type: 'stream_event', event })
  event({ type: 'message_start', message: { role: 'assistant', id: 'm' } })
  event({ type: 'content_block_start', index: 1, content_block: { type: 'text' } })
  const delta = { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '你' } }
  d.receive({ type: 'stream_event', parent_tool_use_id: 'child', event: delta })
  event({ ...delta, index: 0 })
  event({ ...delta, delta: { type: 'thinking_delta', text: 'hidden' } })
  event(delta)
  d.receive({ type: 'assistant', message: { id: 'm', content: [{ type: 'text', text: '你好' }] } })
  assert.deepEqual(
    d.events.map((m) => m.text),
    ['你'],
  )
  assert.equal(d.events[0].id, d.saved[0].id)
  const input = { command: 'pwd' }
  const ask = {
    type: 'control_request',
    request_id: '1',
    request: { subtype: 'can_use_tool', tool_name: 'Bash', input },
  }
  d.receive(ask)
  const stale = d.turn.approvals[0].id
  d.receive({ type: 'control_cancel_request', request_id: '1' })
  assert.throws(() => d.turn.decide(stale, true))
  d.receive({ ...ask, request_id: '2' })
  d.turn.decide(d.turn.approvals[0].id, true)
  assert.deepEqual(obj(d.written.at(-1)?.response).response, { behavior: 'allow', updatedInput: input })
  d.receive({ type: 'result', subtype: 'success', result: '你好' })
  assert.deepEqual(
    d.saved.map((m) => m.text),
    ['你好', 'Bash · 已允许一次'],
  )
  assert.deepEqual(d.ids, ['original'])
  assert.deepEqual(d.ends, [undefined])
})

test('Codex 按线程、轮次、条目过滤，请求无法核对时直接拒绝', () => {
  const d = driver('codex', 'thread')
  d.receive({ id: 1, result: {} })
  assert.equal(d.written.at(-1)?.method, 'thread/resume')
  d.receive({
    id: 2,
    result: {
      thread: { id: 'thread' },
      cwd: '/project',
      sandbox: { type: 'workspaceWrite' },
      approvalPolicy: 'untrusted',
    },
  })
  d.receive({ id: 3, result: { turn: { id: 'turn' } } })
  const params = { threadId: 'thread', turnId: 'turn', itemId: 'a', delta: '甲' }
  const method = 'item/agentMessage/delta'
  d.receive({ method, params: { ...params, threadId: 'old' } })
  d.receive({ method, params: { ...params, turnId: 'old' } })
  d.receive({ method: 'item/reasoning/textDelta', params })
  d.receive({ method, params })
  d.receive({
    method: 'item/completed',
    params: { ...params, item: { id: 'a', type: 'agentMessage', text: '甲乙' } },
  })
  assert.equal(d.events.length, 1)
  assert.equal(d.saved[0].id, d.events[0].id)
  assert.equal(d.saved[0].text, '甲乙')
  const ask = {
    method: 'item/commandExecution/requestApproval',
    id: 5,
    params: { ...params, command: 'pwd' },
  }
  d.receive({ ...ask, params: { ...ask.params, turnId: 'old' } })
  assert.deepEqual(d.written.at(-1)?.result, { decision: 'decline' })
  d.receive({ method: 'item/fileChange/requestApproval', id: 6, params })
  assert.deepEqual(d.written.at(-1)?.result, { decision: 'decline' })
  d.receive(ask)
  const request = d.turn.approvals[0].id
  d.receive({ method: 'serverRequest/resolved', params: { threadId: 'thread', requestId: 5 } })
  assert.throws(() => d.turn.decide(request, true))
  d.receive({ ...ask, id: 7 })
  d.turn.decide(d.turn.approvals[0].id, true)
  assert.deepEqual(d.written.at(-1)?.result, { decision: 'accept' })
  d.interrupt()
  assert.equal(d.written.at(-1)?.method, 'turn/interrupt')
  d.receive({
    method: 'turn/completed',
    params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } },
  })
  assert.deepEqual(d.ends, [undefined])
})

test('ACP 不回放加载历史，过滤推理与非用户内容，仅选一次性权限', () => {
  const d = driver('opencode', 's')
  d.receive({ id: 1, result: { agentCapabilities: { loadSession: true } } })
  assert.equal(d.written.at(-1)?.method, 'session/load')
  function chunk(text: string, sessionUpdate = 'agent_message_chunk', audience = ['user']) {
    d.receive({
      method: 'session/update',
      params: {
        sessionId: 's',
        update: { sessionUpdate, content: { type: 'text', text, annotations: { audience } } },
      },
    })
  }
  chunk('history')
  d.receive({ id: 2, result: {} })
  chunk('thought', 'agent_thought_chunk')
  chunk('hidden', 'agent_message_chunk', ['assistant'])
  chunk('甲')
  chunk('乙')
  const options = ['allow_always', 'allow_once', 'reject_once'].map((kind) => ({
    kind,
    optionId: 'option-' + kind,
  }))
  const params = { sessionId: 's', options, toolCall: { kind: 'execute', rawInput: { command: 'pwd' } } }
  const method = 'session/request_permission'
  d.receive({ id: 5, method, params: { ...params, toolCall: { title: 'title only' } } })
  assert.deepEqual(d.written.at(-1)?.result, {
    outcome: { outcome: 'selected', optionId: 'option-reject_once' },
  })
  d.receive({ id: 6, method, params })
  d.turn.decide(d.turn.approvals[0].id, true)
  assert.deepEqual(d.written.at(-1)?.result, {
    outcome: { outcome: 'selected', optionId: 'option-allow_once' },
  })
  chunk('丙')
  d.receive({ id: 3, result: { stopReason: 'end_turn' } })
  assert.deepEqual(
    d.saved.filter((m) => m.role === 'agent').map((m) => m.text),
    ['甲乙', '丙'],
  )
  assert.deepEqual(d.ends, [undefined])
})

test('原生会话不匹配或无法恢复时不自动切到新会话', () => {
  const a = driver('claude', 'old'),
    b = driver('codex', 'old'),
    c = driver('opencode', 'old')
  a.receive({ type: 'system', subtype: 'init', session_id: 'different' })
  b.receive({ id: 2, result: { thread: { id: 'different' } } })
  c.receive({ id: 1, result: { agentCapabilities: {} } })
  for (const d of [a, b, c]) {
    assert.ok(d.ends[0])
    assert.equal(d.ids.length, 0)
    assert.equal(d.saved.length, 0)
  }
})

test('Claude 在原生续接时同时传递模型、强度与会话权限', () => {
  const d = driver('claude', 'original', { model: 'sonnet', effort: 'high', permission: 'full-access' })
  for (const [flag, value] of [
    ['--permission-mode', 'bypassPermissions'],
    ['--model', 'sonnet'],
    ['--effort', 'high'],
    ['--resume', 'original'],
  ]) {
    assert.equal(d.args[d.args.indexOf(flag) + 1], value)
  }
  const fresh = driver('claude')
  assert.equal(fresh.args[fresh.args.indexOf('--permission-mode') + 1], 'default')
  assert.ok(!fresh.args.includes('--model'))
})

test('Codex 在新建和续接时核对权限与模型，拒绝静默降级或升级', () => {
  for (const [permission, sandbox, type, policy] of [
    ['default', 'workspace-write', 'workspaceWrite', 'untrusted'],
    ['read-only', 'read-only', 'readOnly', 'never'],
    ['full-access', 'danger-full-access', 'dangerFullAccess', 'never'],
  ]) {
    const d = driver('codex', permission === 'default' ? undefined : 't', {
      model: 'test-model',
      effort: 'high',
      permission,
    })
    d.receive({ id: 1, result: {} })
    const params = obj(d.written.at(-1)?.params)
    assert.equal(params.model, 'test-model')
    assert.equal(params.sandbox, sandbox)
    assert.equal(params.approvalPolicy, policy)
    d.receive({
      id: 2,
      result: { thread: { id: 't' }, model: 'test-model', sandbox: { type }, approvalPolicy: policy },
    })
    assert.equal(d.written.at(-1)?.method, 'turn/start')
    assert.equal(obj(d.written.at(-1)?.params).effort, 'high')
    assert.equal(obj(d.written.at(-1)?.params).model, 'test-model')
  }
  for (const mismatch of [
    { sandbox: { type: 'dangerFullAccess' } },
    { approvalPolicy: 'never' },
    { model: 'other' },
  ]) {
    const d = driver('codex', 't', { model: 'expected' })
    d.receive({ id: 1, result: {} })
    d.receive({
      id: 2,
      result: {
        thread: { id: 't' },
        sandbox: { type: 'workspaceWrite' },
        approvalPolicy: 'untrusted',
        model: 'expected',
        ...mismatch,
      },
    })
    assert.match(d.ends[0]!, /未采用/)
    assert.equal(d.written.at(-1)?.method, 'thread/resume')
  }
})

test('OpenCode 需逐项确认模式和模型，设置完成前拒绝工具请求', () => {
  const config = (mode: string, model: string) => ({
    configOptions: [
      { id: 'agent', category: 'mode', currentValue: mode },
      { id: 'llm', category: 'model', currentValue: model },
    ],
  })
  for (const pair of [
    ['plan', 'p/m'],
    ['plan', 'old'],
    ['build', 'p/m'],
  ]) {
    const d = driver('opencode', 's', { permission: 'plan', model: 'p/m' })
    d.receive({ id: 1, result: { agentCapabilities: { loadSession: true } } })
    d.receive({ id: 2, result: config('build', 'old') })
    assert.equal(d.written.at(-1)?.method, 'session/set_config_option')
    assert.deepEqual(d.written.at(-1)?.params, { sessionId: 's', configId: 'agent', value: 'plan' })
    d.receive({
      id: 9,
      method: 'session/request_permission',
      params: {
        sessionId: 's',
        toolCall: { rawInput: { command: 'ls' } },
        options: [{ kind: 'allow_once', optionId: 'a' }],
      },
    })
    assert.equal(d.turn.approvals.length, 0)
    assert.deepEqual(d.written.at(-1)?.result, { outcome: { outcome: 'cancelled' } })
    d.receive({ id: 4, result: config('plan', 'old') })
    assert.deepEqual(d.written.at(-1)?.params, { sessionId: 's', configId: 'llm', value: 'p/m' })
    d.receive({ id: 5, result: config(pair[0], pair[1]) })
    if (pair[0] === 'plan' && pair[1] === 'p/m') assert.equal(d.written.at(-1)?.method, 'session/prompt')
    else {
      assert.match(d.ends[0]!, /未确认/)
      assert.ok(!d.written.some((m) => m.method === 'session/prompt'))
    }
  }
})

test('Claude 用原生调用 ID 合并命令、审批和结果，保留子工具并丢弃隐藏正文', () => {
  const d = driver('claude', 't')
  d.receive({ type: 'system', subtype: 'init', session_id: 't' })
  const input = { command: 'cat note.txt' }
  const child = { parent_tool_use_id: 'parent' }
  d.receive({
    type: 'assistant',
    ...child,
    message: {
      content: [
        { type: 'text', text: 'private-text' },
        { type: 'thinking', thinking: 'private-thinking' },
        { type: 'tool_use', id: 'call', name: 'Bash', input },
      ],
    },
  })
  d.receive({
    type: 'control_request',
    request_id: 'request',
    request: { subtype: 'can_use_tool', input, tool_name: 'Bash', tool_use_id: 'call' },
  })
  d.turn.decide(d.turn.approvals[0].id, true)
  d.receive({
    type: 'user',
    ...child,
    message: {
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'call',
          content: [
            { type: 'text', text: 'result' },
            { type: 'image', data: 'private-image' },
          ],
        },
      ],
    },
  })
  assert.equal(new Set(d.saved.map((m) => m.id)).size, 1)
  assert.doesNotMatch(JSON.stringify(d.saved), /private-/)
  const last = d.saved.at(-1)!.step!
  assert.equal(last.command, input.command)
  assert.equal(last.approval, '已允许一次')
  assert.equal(last.child, true)
  assert.equal(last.output, 'result')
  assert.equal(last.status, 'completed')
  const usage = {
    input_tokens: 10,
    cache_read_input_tokens: 80,
    cache_creation_input_tokens: 10,
    output_tokens: 15,
  }
  d.receive({ type: 'stream_event', event: { type: 'message_delta', usage } })
  assert.equal(d.turn.usage?.context, 115)
  d.receive({ type: 'result', subtype: 'success', usage, modelUsage: { test: { contextWindow: 200 } } })
  const req = d.written.at(-1)!
  assert.equal(obj(req.request).detail, 'summary')
  d.receive({
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: req.request_id,
      response: {
        totalTokens: 117,
        maxTokens: 200,
        isAutoCompactEnabled: true,
        autoCompactThreshold: 165,
        memoryFiles: ['private-path'],
        categories: [
          { id: 'system_prompt', kind: 'used', tokens: 10 },
          { name: 'Messages', tokens: 107 },
          { id: 'skills', kind: 'deferred', tokens: 80 },
          { name: 'Free space', tokens: 83 },
        ],
      },
    },
  })
  assert.deepEqual(d.ends, [undefined])
  assert.equal(d.turn.usage?.input, 100)
  assert.equal(d.turn.usage?.cacheRead, 80)
  assert.equal(d.turn.usage?.context, 117)
  assert.deepEqual(d.turn.usage?.nativeAutoCompact, { enabled: true, threshold: 165 })
  assert.deepEqual(d.turn.usage?.breakdown, [
    { label: '系统提示词', tokens: 10 },
    { label: '对话消息', tokens: 107 },
  ])
  assert.doesNotMatch(JSON.stringify(d.turn.usage), /private-/)
})

test('Codex 按轮次累加新请求，忽略重复快照、其他线程和推理，保存失败命令的退出码', () => {
  const d = driver('codex', 't')
  d.receive({ id: 1, result: {} })
  d.receive({
    id: 2,
    result: { thread: { id: 't' }, sandbox: { type: 'workspaceWrite' }, approvalPolicy: 'untrusted' },
  })
  d.receive({ id: 3, result: { turn: { id: 'turn' } } })
  const params = { threadId: 't', turnId: 'turn' }
  const item = { id: 'cmd', type: 'commandExecution', command: 'cat note.txt' }
  d.receive({ method: 'item/started', params: { ...params, item } })
  d.receive({
    method: 'item/completed',
    params: { ...params, item: { ...item, exitCode: 1, durationMs: 25, aggregatedOutput: 'missing' } },
  })
  assert.equal(d.saved[0].id, d.saved[1].id)
  const s = d.saved[1].step!
  assert.deepEqual([s.output, s.exitCode, s.status, s.durationMs], ['missing', 1, 'failed', 25])
  const update = (total: number, threadId = 't') =>
    d.receive({
      method: 'thread/tokenUsage/updated',
      params: {
        ...params,
        threadId,
        tokenUsage: {
          last: { inputTokens: 100, cachedInputTokens: 75, outputTokens: 5, totalTokens: 105 },
          total: { totalTokens: total },
          modelContextWindow: 200000,
        },
      },
    })
  update(10000, 'other')
  update(15000)
  update(15000)
  update(15105)
  assert.equal(d.turn.usage?.input, 200)
  assert.equal(d.turn.usage?.output, 10)
  assert.equal(d.turn.usage?.cacheRead, 150)
  assert.equal(d.turn.usage?.context, 105)
  assert.equal(d.turn.usage?.limit, 200000)
})

test('OpenCode 将增量工具更新合并，按独立口径读取本轮缓存与上下文', () => {
  const d = driver('opencode')
  d.receive({ id: 1, result: {} })
  d.receive({ id: 2, result: { sessionId: 's' } })
  function update(update: Frame) {
    d.receive({ method: 'session/update', params: { sessionId: 's', update } })
  }
  update({ sessionUpdate: 'tool_call', toolCallId: 'a', name: 'shell', status: 'pending' })
  update({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'a',
    rawInput: { command: 'pwd' },
    status: 'in_progress',
  })
  update({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'a',
    status: 'completed',
    rawOutput: { metadata: { exit: 0 } },
    content: [
      { type: 'content', content: { type: 'text', text: '/project' } },
      {
        type: 'content',
        content: { type: 'text', text: 'private', annotations: { audience: ['assistant'] } },
      },
    ],
  })
  assert.equal(new Set(d.saved.map((m) => m.id)).size, 1)
  const step = d.saved.at(-1)!.step!
  assert.deepEqual([step.command, step.output, step.exitCode], ['pwd', '/project', 0])
  update({ sessionUpdate: 'usage_update', used: 100, size: 200 })
  d.receive({
    id: 3,
    result: {
      stopReason: 'end_turn',
      usage: {
        inputTokens: 10,
        outputTokens: 15,
        cachedReadTokens: 70,
        cachedWriteTokens: 20,
        totalTokens: 115,
      },
    },
  })
  const u = d.turn.usage!
  assert.deepEqual([u.context, u.limit, u.cacheRead, u.input, u.output], [100, 200, 70, 100, 15])
})

test('Claude 模型报告按本轮主模型关联，用量包含子任务时不猜测，拒绝敏感或非法 ID', () => {
  function finish(initial: string, ids: string[]) {
    const d = driver('claude', 'native', { model: 'sonnet' })
    d.receive({ type: 'system', subtype: 'init', session_id: 'native', model: initial })
    d.receive({
      type: 'stream_event',
      event: { type: 'message_start', message: { id: 'm1', role: 'assistant', model: 'response-route' } },
    })
    const modelUsage = Object.fromEntries(ids.map((id) => [id, { contextWindow: 1000 }]))
    d.receive({
      type: 'result',
      subtype: 'success',
      usage: { input_tokens: 5, output_tokens: 2 },
      modelUsage,
    })
    d.receive({
      type: 'control_response',
      response: { subtype: 'success', request_id: d.written.at(-1)?.request_id, response: {} },
    })
    return d.turn.usage?.claudeModel
  }
  assert.deepEqual(finish('vendor/main[1m]', ['vendor/child', 'vendor/main[1m]']), {
    requested: 'sonnet',
    id: 'vendor/main[1m]',
  })
  assert.equal(finish('main', ['child-a', 'child-b']), undefined)
  assert.equal(finish('main', ['invalid id']), undefined)
  assert.equal(finish('main', ['sk-' + 'a'.repeat(25)]), undefined)
})

test('原生协议保留图片与文本，并拒绝未声明图片能力的 ACP', () => {
  const options = { images: [{ mime: 'image/png' as const, data: 'AQID' }] }
  const text = { type: 'text', text: 'hi' }
  const c = driver('claude', undefined, options)
  assert.deepEqual(obj(c.written[0].message).content, [
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AQID' } },
    text,
  ])
  const d = driver('codex', 'thread', options)
  d.receive({ id: 1, result: {} })
  d.receive({
    id: 2,
    result: {
      thread: { id: 'thread' },
      cwd: '/project',
      sandbox: { type: 'workspaceWrite' },
      approvalPolicy: 'untrusted',
    },
  })
  assert.deepEqual(obj(d.written.at(-1)?.params).input, [
    text,
    { type: 'image', url: 'data:image/png;base64,AQID' },
  ])
  const o = driver('opencode', undefined, options)
  o.receive({ id: 1, result: { agentCapabilities: { promptCapabilities: { image: true } } } })
  o.receive({ id: 2, result: { sessionId: 's' } })
  assert.deepEqual(obj(o.written.at(-1)?.params).prompt, [
    text,
    { type: 'image', mimeType: 'image/png', data: 'AQID' },
  ])
  const unsupported = driver('opencode', undefined, options)
  unsupported.receive({ id: 1, result: {} })
  assert.match(unsupported.ends[0]!, /未声明支持图片/)
  assert.equal(unsupported.written.length, 1)
})

test('OpenCode 中断等待原 prompt 结束，迟到的输出、配置、审批都不能进入下一轮', () => {
  const d = driver('opencode')
  d.receive({ id: 1, result: {} })
  d.receive({ id: 2, result: { sessionId: 'native' } })
  assert.equal(d.interrupt(), 'await-prompt')
  assert.equal(d.written.at(-1)?.method, 'session/cancel')
  d.receive({
    method: 'session/update',
    params: {
      sessionId: 'native',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '过期' } },
    },
  })
  d.receive({ id: 3, method: 'session/request_permission', params: { sessionId: 'native' } })
  assert.deepEqual(d.written.at(-1)?.result, { outcome: { outcome: 'cancelled' } })
  assert.equal(d.turn.approvals.length, 0)
  assert.deepEqual(d.events, [])
  assert.deepEqual(d.ends, [])
  d.receive({ id: 3, result: { stopReason: 'cancelled' } })
  assert.deepEqual(d.ends, ['任务已中断'])
  assert.deepEqual(d.saved, [])
})

test('Codex 用活跃轮次追加，核对响应 ID，追加失败和迟到的错误都不终止主任务', () => {
  const d = driver('codex')
  d.receive({
    id: 2,
    result: { thread: { id: 'T' }, sandbox: { type: 'workspaceWrite' }, approvalPolicy: 'untrusted' },
  })
  assert.equal(d.turn.steering.mode, undefined)
  d.receive({ id: 3, result: { turn: { id: 'R' } } })
  const results: string[] = []
  const add = () =>
    d.turn.steering.begin(
      'test',
      () => ({ id: 'test', text: 'extra', images: [{ mime: 'image/png', data: 'aW1n' }] }),
      (r) => results.push(r),
    )
  add()
  const first = d.written.at(-1)!
  assert.equal(first.method, 'turn/steer')
  assert.deepEqual(first.params, {
    threadId: 'T',
    expectedTurnId: 'R',
    input: [
      { type: 'text', text: 'extra' },
      { type: 'image', url: 'data:image/png;base64,aW1n' },
    ],
  })
  d.receive({ id: first.id, result: { turnId: 'R' } })
  add()
  d.receive({ id: first.id, error: { code: -32000 } })
  assert.deepEqual(results, ['accepted'])
  d.receive({ id: d.written.at(-1)!.id, error: { code: -32601 } })
  add()
  d.receive({ id: d.written.at(-1)!.id, result: { turnId: 'other' } })
  assert.deepEqual(results, ['accepted', 'rejected', 'unknown'])
  assert.deepEqual(d.ends, [])
  assert.equal(d.written.filter((r) => r.method === 'turn/start').length, 1)
  assert.equal(
    d.written.some((r) => r.method === 'turn/interrupt'),
    false,
  )
  d.receive({ method: 'turn/completed', params: { threadId: 'T', turn: { id: 'R', status: 'completed' } } })
  assert.deepEqual(d.ends, [undefined])
})

test('Claude 立即发送追加，不等待工具，审批和子任务均不能代替原生回执', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const d = driver('claude', 'session')
  d.receive({ type: 'system', subtype: 'init', session_id: 'session' })
  const results: string[] = []
  assert.equal(d.turn.steering.mode, 'ready')
  d.turn.steering.begin(
    'item',
    () => ({ id: 'item', text: 'extra' }),
    (r) => results.push(r),
  )
  assert.equal(d.written.length, 2)
  const row = d.written.at(-1)!
  assert.equal(row.type, 'user')
  assert.equal(row.priority, 'next')
  const tool = {
    type: 'assistant',
    message: { id: 'm', content: [{ type: 'tool_use', id: 't', name: 'Read' }] },
  }
  d.receive({ ...tool, parent_tool_use_id: 'child' })
  d.receive(tool)
  t.mock.timers.tick(60000)
  d.receive({ ...row, isReplay: true, uuid: 'unrelated' })
  assert.deepEqual(results, [])
  d.receive({ ...row, isReplay: true })
  d.receive({ ...row, isReplay: true })
  assert.deepEqual(results, ['accepted'])
  d.receive({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't' }] } })
  d.receive({ type: 'result', subtype: 'success', result: 'ok' })
  assert.equal(d.written.length, 2)
  assert.deepEqual(d.ends, [undefined])
})

test('Claude 恢复后台通知的零轮次结果不能提前结束后续消息', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const d = driver('claude', 'session')
  const init = { type: 'system', subtype: 'init', session_id: 'session' }
  const empty = {
    type: 'result',
    subtype: 'success',
    num_turns: 0,
    result: '',
    usage: { input_tokens: 0, output_tokens: 0 },
    queued_turn_count: 0,
  }
  d.receive({ type: 'system', subtype: 'task_notification' })
  d.receive(init)
  d.receive(empty)
  assert.deepEqual(d.ends, [])
  assert.equal(d.written.length, 1)
  d.receive(init)
  t.mock.timers.tick(30000)
  assert.deepEqual(d.ends, [])
  d.receive({ type: 'result', subtype: 'success', num_turns: 1, result: '真的回复' })
  assert.deepEqual(d.ids, ['session'])
  assert.deepEqual(
    d.saved.map((m) => m.text),
    ['真的回复'],
  )
  assert.deepEqual(d.ends, [undefined])
  const stalled = driver('claude', 'session')
  stalled.receive(init)
  stalled.receive(empty)
  t.mock.timers.tick(15001)
  assert.deepEqual(stalled.ends, [])
  stalled.receive(init)
  stalled.receive({ type: 'result', subtype: 'success', num_turns: 1, result: '延迟回复' })
  assert.deepEqual(stalled.ends, [undefined])
  assert.equal(stalled.written.length, 1)
  const failed = driver('claude', 'session')
  failed.receive(init)
  failed.receive({ ...empty, num_turns: 1, terminal_reason: 'completed' })
  assert.match(failed.ends[0]!, /未返回有效回复/)
})

test('Claude 纯文本生成中直接发送，原结果早于回执时保留后续回复并合计用量', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const d = driver('claude', 'session')
  const init = { type: 'system', subtype: 'init', session_id: 'session' }
  d.receive(init)
  const results: string[] = []
  d.turn.steering.begin(
    'item',
    () => ({ id: 'item', text: '补充' }),
    (r) => results.push(r),
  )
  const insert = d.written.at(-1)!
  assert.equal(obj(insert.message).content, '补充')
  const result = {
    type: 'result',
    subtype: 'success',
    num_turns: 1,
    queued_turn_count: 0,
    usage: { input_tokens: 30, output_tokens: 4 },
  }
  d.receive({ ...result, result: '原回复' })
  assert.deepEqual(d.ends, [])
  assert.deepEqual(results, [])
  d.receive(init)
  d.receive({ ...insert, isReplay: true })
  assert.deepEqual(results, ['accepted'])
  d.receive({ ...result, result: '补充回复' })
  assert.equal(d.turn.usage?.input, 60)
  assert.equal(d.turn.usage?.output, 8)
  assert.deepEqual(
    d.saved.map((m) => m.text),
    ['原回复', '补充回复'],
  )
  t.mock.timers.tick(16000)
  assert.deepEqual(d.ends, [undefined])
  assert.equal(d.written.filter((r) => r.type === 'user').length, 2)
})

test('OpenCode 仅在 ACP 声明 steering 时追加，promptRequired 不发送第二个 prompt', () => {
  for (const supported of [false, true]) {
    const d = driver('opencode')
    d.receive({ id: 1, result: { _meta: { steering: { supported } } } })
    d.receive({ id: 2, result: { sessionId: 's' } })
    assert.equal(d.turn.steering.mode, supported ? 'ready' : undefined)
    if (!supported) continue
    const results: string[] = []
    for (const outcome of ['injected', 'promptRequired']) {
      d.turn.steering.begin(
        'id',
        () => ({ id: 'id', text: 'extra' }),
        (r) => results.push(r),
      )
      const sent = d.written.at(-1)!
      assert.equal(sent.method, '_session/steering')
      assert.deepEqual(sent.params, { sessionId: 's', prompt: [{ type: 'text', text: 'extra' }] })
      d.receive({ id: sent.id, result: { outcome } })
    }
    assert.deepEqual(results, ['accepted', 'rejected'])
    assert.deepEqual(d.ends, [])
    assert.equal(d.written.filter((r) => r.method === 'session/prompt').length, 1)
  }
})

const colors = [
  { label: '松绿', description: '树林' },
  { label: '海蓝', description: '海岸' },
]
test('Claude 的多题、单选、多选和自由文本只能回答一次，不能被普通批准代替', () => {
  const d = driver('claude', 'original', { permission: 'full-access' })
  d.receive({ type: 'system', subtype: 'init', session_id: 'original' })
  const questions = [
    { header: '主题', question: '颜色？', options: colors, multiSelect: false },
    { header: '内容', question: '包含什么？', options: colors, multiSelect: true },
    { header: '其他', question: '别名？', options: colors, multiSelect: false },
  ]
  const frame = {
    type: 'control_request',
    request_id: 'q',
    request: {
      subtype: 'can_use_tool',
      tool_name: 'AskUserQuestion',
      tool_use_id: 'tool',
      input: { questions },
    },
  }
  d.receive(frame)
  const a = d.turn.approvals[0]
  assert.equal(a.questions?.length, 3)
  assert.equal(a.interactive, true)
  assert.throws(() => d.turn.decide(a.id, true))
  const answers = [{ selected: [1] }, { selected: [0, 1] }, { selected: [], text: '青色' }]
  for (const bad of [
    { selected: [] },
    { selected: [0, 1] },
    { selected: [-1] },
    { selected: [0, 0] },
    { selected: [9] },
    { selected: [0], text: '其他' },
    { selected: [], text: 'password=test' },
  ])
    assert.throws(() => d.turn.answer(a.id, [bad, ...answers.slice(1)]))
  d.turn.answer(a.id, answers)
  assert.deepEqual(obj(d.written.at(-1)?.response).response, {
    behavior: 'allow',
    updatedInput: {
      questions,
      answers: { '颜色？': '海蓝', '包含什么？': '松绿, 海蓝', '别名？': '青色' },
    },
  })
  assert.throws(() => d.turn.answer(a.id, answers))
  d.receive({ ...frame, request_id: 'q2' })
  const withdrawn = d.turn.approvals[0].id
  d.receive({ type: 'control_cancel_request', request_id: 'q2' })
  assert.throws(() => d.turn.answer(withdrawn, answers))
  d.receive({ ...frame, request_id: 'q3' })
  d.turn.answer(d.turn.approvals[0].id, null)
  assert.equal(obj(obj(d.written.at(-1)?.response).response).behavior, 'deny')
  d.turn.close()
})

test('Codex 提问按 thread、turn 和问题 ID 对应，密文问题及失效回执不接受', () => {
  const d = driver('codex', 'thread')
  d.receive({ id: 1, result: {} })
  d.receive({
    id: 2,
    result: {
      thread: { id: 'thread' },
      cwd: '/project',
      sandbox: { type: 'workspaceWrite' },
      approvalPolicy: 'untrusted',
    },
  })
  d.receive({ id: 3, result: { turn: { id: 'turn' } } })
  const row = {
    id: 7,
    method: 'item/tool/requestUserInput',
    params: {
      threadId: 'thread',
      turnId: 'turn',
      itemId: 'item',
      questions: [
        { id: 'theme', question: '主题', header: '颜色', options: colors, isSecret: false, isOther: false },
      ],
    },
  }
  d.receive({ ...row, params: { ...row.params, turnId: 'old' } })
  d.receive({
    ...row,
    params: { ...row.params, questions: [{ ...row.params.questions[0], isSecret: true }] },
  })
  assert.equal(d.turn.approvals.length, 0)
  d.receive(row)
  const id = d.turn.approvals[0].id
  assert.throws(() => d.turn.answer(id, [{ selected: [], text: '其他' }]))
  d.turn.answer(id, [{ selected: [0] }])
  assert.deepEqual(d.written.at(-1)?.result, { answers: { theme: { answers: ['松绿'] } } })
  d.receive({ ...row, id: 9 })
  d.receive({ method: 'serverRequest/resolved', params: { threadId: 'thread', requestId: 9 } })
  assert.equal(d.turn.approvals.length, 0)
  d.turn.close()
})

test('OpenCode ACP 声明表单能力，校验会话并回传原始选项值和自填字段', () => {
  const d = driver('opencode', 's')
  assert.deepEqual(obj(obj(d.written[0].params).clientCapabilities).elicitation, { form: {} })
  d.receive({ id: 1, result: { agentCapabilities: { loadSession: true } } })
  d.receive({ id: 2, result: {} })
  const choices = [
    { const: 'green', title: '松绿' },
    { const: 'blue', title: '海蓝' },
  ]
  const properties = {
    q0: { type: 'string', title: '主题', oneOf: choices },
    q1: { type: 'array', title: '搭配', items: { anyOf: choices } },
    q1_custom: { type: 'string', title: '更多' },
  }
  const params = {
    sessionId: 's',
    mode: 'form',
    message: '颜色',
    requestedSchema: { type: 'object', properties },
  }
  const method = 'elicitation/create'
  for (const changes of [
    { mode: 'url' },
    { sessionId: 'other' },
    { message: 'password' },
    { requestedSchema: { type: 'object', properties: { email: { type: 'string', format: 'email' } } } },
  ]) {
    d.receive({ id: 5, method, params: { ...params, ...changes } })
    assert.deepEqual(d.written.at(-1)?.result, { action: 'cancel' })
  }
  d.receive({ id: 6, method, params })
  assert.equal(d.turn.approvals[0].questions?.length, 2)
  d.turn.answer(d.turn.approvals[0].id, [{ selected: [1] }, { selected: [0, 1], text: '青色' }])
  assert.deepEqual(JSON.parse(JSON.stringify(d.written.at(-1)?.result)), {
    action: 'accept',
    content: { q0: 'blue', q1: ['green', 'blue'], q1_custom: '青色' },
  })
  d.receive({ id: 7, method, params })
  d.receive({ method: '$/cancel_request', params: { requestId: 7 } })
  assert.equal(d.turn.approvals.length, 0)
  d.turn.close()
})

test('Claude accepts empty MCP inputs for explicit approval, malformed and non-MCP calls stay denied', () => {
  const d = driver('claude', 'original')
  d.receive({ type: 'system', session_id: 'original', subtype: 'init', permissionMode: 'default' })
  const ask = (id: string, name: string, input: unknown) =>
    d.receive({
      type: 'control_request',
      request_id: id,
      request: { subtype: 'can_use_tool', tool_name: name, input },
    })
  ask('a', 'Bash', {})
  ask('b', 'mcp__fixture__ping', null)
  assert.equal(d.turn.approvals.length, 0)
  ask('c', 'mcp__fixture__ping', {})
  assert.equal(d.turn.approvals.length, 1)
  d.turn.decide(d.turn.approvals[0].id, true)
  assert.equal(obj(obj(d.written.at(-1)?.response).response).behavior, 'allow')
  d.turn.close()
})

test('Codex only accepts confirmed MCP tool calls for this exact turn and never saves permission', () => {
  const d = driver('codex', 'thread')
  d.receive({ id: 1, result: {} })
  d.receive({
    id: 2,
    result: {
      thread: { id: 'thread' },
      cwd: '/project',
      sandbox: { type: 'workspaceWrite' },
      approvalPolicy: 'untrusted',
    },
  })
  d.receive({ id: 3, result: { turn: { id: 'turn' } } })
  const params = {
    threadId: 'thread',
    turnId: 'turn',
    serverName: 'fixture',
    mode: 'form',
    requestedSchema: { type: 'object', properties: {} },
    _meta: {
      codex_approval_kind: 'mcp_tool_call',
      tool_name: 'ping',
      tool_params: {},
      persist: ['always'],
    },
  }
  const ask = (id: number, p: Frame) =>
    d.receive({ id, method: 'mcpServer/elicitation/request', params: { ...params, ...p } })
  for (const [i, patch] of [
    { turnId: 'other' },
    { mode: 'url' },
    { requestedSchema: { type: 'object', properties: { password: {} } } },
    { _meta: {} },
  ].entries()) {
    ask(10 + i, patch)
    assert.equal(obj(d.written.at(-1)?.result).action, 'decline')
  }
  ask(20, {})
  assert.equal(d.turn.approvals.length, 1)
  d.turn.decide(d.turn.approvals[0].id, true)
  assert.deepEqual(d.written.at(-1)?.result, { action: 'accept', content: {} })
  d.turn.close()
})

test('Codex resolves a skill in this project and only accepts the app-server path', () => {
  const d = driver('codex', 'thread', { text: '$triage check' })
  d.receive({ id: 1, result: {} })
  d.receive({
    id: 2,
    result: {
      thread: { id: 'thread' },
      cwd: '/project',
      sandbox: { type: 'workspaceWrite' },
      approvalPolicy: 'untrusted',
    },
  })
  assert.equal(d.written.at(-1)?.method, 'skills/list')
  d.receive({
    id: 6,
    result: {
      data: [
        { cwd: '/other', skills: [{ name: 'triage', path: '/other/SKILL.md' }] },
        { cwd: '/project', skills: [{ name: 'triage', path: '/trusted/SKILL.md', enabled: true }] },
      ],
    },
  })
  assert.equal(d.written.at(-1)?.method, 'turn/start')
  assert.deepEqual(obj(d.written.at(-1)?.params).input, [
    { type: 'text', text: '$triage check' },
    { type: 'skill', name: 'triage', path: '/trusted/SKILL.md' },
  ])
  d.turn.close()
})

test('Claude 后台任务在首个 result 后仍受跟踪，复核任务结束后接收原生后续回答', () => {
  const d = driver('claude', 'native')
  const system = (subtype: string, extra: Frame = {}) =>
    d.receive({ type: 'system', subtype, session_id: 'native', ...extra })
  system('init')
  const task = { task_id: 'a', run_id: '2', task_type: 'local_agent', description: 'private data' }
  system('background_tasks_changed', { tasks: [task] })
  system('task_started', task)
  system('task_progress', { ...task, usage: { tool_uses: 1 } })
  system('task_notification', { ...task, run_id: 'z-previous', status: 'completed' })
  assert.equal(d.turn.progress.background, 1)
  d.receive({ type: 'result', subtype: 'success', result: '正在处理', usage: { output_tokens: 9 } })
  assert.deepEqual(d.ends, [])
  assert.equal(d.turn.progress.phase, 'background')
  assert.equal(d.reusable?.(), undefined)
  system('background_tasks_changed', { tasks: [] })
  system('task_notification', { ...task, status: 'completed', summary: 'private data' })
  assert.equal(d.turn.progress.background, undefined)
  system('init')
  d.receive({ type: 'result', subtype: 'success', result: '核对完成', usage: { output_tokens: 3 } })
  const stats = d.written.at(-1)!
  d.receive({
    type: 'control_response',
    response: { request_id: stats.request_id, subtype: 'success', response: {} },
  })
  assert.deepEqual(d.ends, [undefined])
  assert.equal(d.turn.usage?.output, 12)
  assert.equal(d.saved.filter((r) => r.step).at(-1)?.step?.status, 'completed')
  assert.ok(d.saved.some((r) => r.text === '核对完成'))
  assert.ok(!JSON.stringify(d.saved).includes('private data'))
})

test('Claude 前台任务进度不计作后台，转入后台、过期通知和任务快照分别处理', () => {
  const d = driver('claude', 'test')
  const emit = (subtype: string, fields: Frame = {}) =>
    d.receive({ type: 'system', session_id: 'test', subtype, ...fields })
  emit('init')
  const task = { task_id: 'test-id', run_id: '01' }
  emit('task_started', { ...task, is_backgrounded: false })
  emit('task_progress', { ...task, usage: { tool_uses: 1 } })
  assert.equal(d.turn.progress.background, undefined)
  emit('task_updated', { ...task, patch: { is_backgrounded: true } })
  assert.equal(d.turn.progress.background, 1)
  emit('task_notification', { ...task, status: 'completed' })
  emit('task_progress', task)
  assert.equal(d.turn.progress.background, undefined)
  emit('background_tasks_changed', { tasks: [{ ...task, run_id: '02' }, { task_id: 'second' }] })
  emit('task_notification', { ...task, status: 'completed' })
  assert.equal(d.turn.progress.background, 2)
  emit('background_tasks_changed', { tasks: [] })
  assert.equal(d.turn.progress.background, undefined)
  d.turn.close()
})

test('Claude 静默后台工作跨越空结果等待和无进展时限，前台和后台结束后恢复', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const d = driver('claude', 'native')
  d.turn.startDeadline()
  const system = (subtype: string, data: Frame = {}) =>
    d.receive({ type: 'system', subtype, session_id: 'native', ...data })
  const empty = { type: 'result', subtype: 'success', num_turns: 0, result: '' }
  system('init')
  d.receive(empty)
  system('task_started', { task_id: 'long', is_backgrounded: true })
  t.mock.timers.tick(35 * 60000)
  assert.deepEqual(d.ends, [])
  d.receive(empty)
  t.mock.timers.tick(5 * 60 * 60000)
  assert.deepEqual(d.ends, [])
  assert.equal(d.turn.stopped, false)
  assert.equal(d.turn.remaining, undefined)
  assert.equal(d.turn.progress.background, 1)
  system('task_notification', { task_id: 'long', status: 'completed' })
  system('init')
  const message = (type: string, part: Frame) => d.receive({ type, message: { content: [part] } })
  message('assistant', {
    type: 'tool_use',
    name: 'Bash',
    id: 'b',
    input: { command: 'sleep 5', timeout: 600000 },
  })
  assert.equal(d.turn.progress.bashTimeoutMs, 600000)
  message('assistant', { type: 'tool_use', name: 'Agent', id: 'sub' })
  t.mock.timers.tick(31 * 60000)
  message('user', { type: 'tool_result', tool_use_id: 'b' })
  assert.equal(d.turn.progress.executing, 1)
  assert.equal(d.turn.progress.bashTimeoutMs, undefined)
  t.mock.timers.tick(31 * 60000)
  assert.equal(d.turn.stopped, false)
  message('user', { type: 'tool_result', tool_use_id: 'sub' })
  assert.deepEqual(d.turn.remaining, { idleMs: 30 * 60000 })
  t.mock.timers.tick(30 * 60000)
  assert.equal(d.turn.timedOut, true)
  d.turn.close()
})

test('后台工作侧栏仅沿用安全工具说明，多个任务分列，结束后清理', () => {
  const d = driver('claude', 'native')
  const system = (subtype: string, data: Frame = {}) =>
    d.receive({ type: 'system', subtype, session_id: 'native', ...data })
  system('init')
  d.receive({
    type: 'assistant',
    message: {
      content: [
        {
          type: 'tool_use',
          id: 'bash-call',
          name: 'Bash',
          input: { description: '编译测试模块', command: 'make -C /tmp/work' },
        },
        {
          type: 'tool_use',
          id: 'sub-call',
          name: 'Agent',
          input: { description: '检查 /tmp/private/data', prompt: 'private prompt' },
        },
        {
          type: 'tool_use',
          id: 'secret-call',
          name: 'Bash',
          input: { description: 'secret=private', command: 'ls' },
        },
      ],
    },
  })
  assert.equal(d.turn.workNow.jobs.length, 3)
  const tasks = [
    {
      task_id: 'raw-task-a',
      task_type: 'local_bash',
      tool_use_id: 'bash-call',
      description: 'private text',
    },
    { task_id: 'raw-task-b', task_type: 'local_agent', tool_use_id: 'sub-call' },
  ]
  system('background_tasks_changed', { tasks })
  d.receive({
    type: 'user',
    message: {
      content: ['bash-call', 'sub-call', 'secret-call'].map((tool_use_id) => ({
        type: 'tool_result',
        tool_use_id,
        content: 'private output',
      })),
    },
  })
  const jobs = d.turn.workNow.jobs
  assert.deepEqual(
    jobs.map((j) => [j.background, j.kind, j.title]),
    [
      [true, '命令', '编译测试模块'],
      [true, '子任务', undefined],
    ],
  )
  assert.doesNotMatch(JSON.stringify(jobs), /private|raw-task|bash-call|tmp|make|secret/)
  system('task_notification', { ...tasks[0], status: 'completed' })
  assert.equal(d.turn.workNow.jobs.length, 1)
  system('background_tasks_changed', { tasks: [] })
  assert.deepEqual(d.turn.workNow.jobs, [])
  d.turn.close()
})

test('Claude 原生后台清单与前台步骤分离，快照先到仍能补齐关联、层级和进度', () => {
  const d = driver('claude', 'local')
  const emit = (subtype: string, extra: Frame = {}) =>
    d.receive({ type: 'system', session_id: 'local', subtype, ...extra })
  emit('init')
  d.receive({
    type: 'assistant',
    message: {
      content: [
        {
          type: 'tool_use',
          id: 't01',
          name: 'Bash',
          input: { description: '验证子模块', command: 'echo ok' },
        },
      ],
    },
  })
  const agent = {
    task_type: 'local_agent',
    task_id: 'native-agent',
    run_id: 'a',
    description: '核对构建结果',
  }
  const shell = {
    task_type: 'local_bash',
    task_id: 'native-shell',
    run_id: 'b',
    description: '执行测试',
    parent_task_id: agent.task_id,
  }
  emit('background_tasks_changed', { tasks: [shell, agent] })
  emit('task_started', { ...shell, tool_use_id: 't01', is_backgrounded: true })
  emit('task_progress', {
    ...agent,
    usage: { tool_uses: 4, total_tokens: 300, duration_ms: 2300 },
    summary: 'private progress',
    prompt: 'raw instructions',
  })
  emit('task_updated', { ...agent, patch: { status: 'paused', description: '等待核对' } })
  const [job, parent] = d.turn.workNow.jobs
  assert.equal(d.turn.workNow.jobs.length, 2)
  assert.equal(job.parent, parent.id)
  assert.equal(parent.state, 'paused')
  assert.equal(parent.tools, 4)
  assert.equal(parent.tokens, 300)
  assert.equal(parent.title, '等待核对')
  assert.equal(job.title, '验证子模块')
  assert.ok(parent.elapsedMs >= 2300)
  assert.equal(job.readable, true)
  assert.doesNotMatch(
    JSON.stringify(d.turn.workNow),
    /native-|t01|private progress|raw instructions|echo ok/,
  )
  d.receive({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 't01', content: 'started' }] },
  })
  d.receive({ type: 'result', subtype: 'success', result: '已启动', usage: { output_tokens: 4 } })
  assert.equal(d.turn.workNow.jobs[0].id, job.id)
  assert.equal(d.ends.length, 0)
  emit('background_tasks_changed', { tasks: [agent] })
  assert.equal(d.turn.workNow.jobs.length, 1)
  emit('task_started', shell)
  assert.equal(d.turn.workNow.jobs.length, 1)
  d.turn.close()
})

test('Claude 后台输出按需只读，校验任务、请求及生命周期，不进会话记录', async () => {
  const d = driver('claude', 'local')
  const emit = (tasks: Frame[]) =>
    d.receive({ type: 'system', session_id: 'local', subtype: 'background_tasks_changed', tasks })
  const job = { task_id: 'secret-id', task_type: 'local_bash', description: '读取 /tmp/private' }
  emit([job])
  const id = d.turn.workNow.jobs[0].id
  assert.equal(d.turn.workNow.jobs[0].title, undefined)
  const before = d.written.length
  await assert.rejects(d.turn.taskTail('secret-id'))
  assert.equal(d.written.length, before)
  const response = (output: string, task_id?: string) =>
    d.receive({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: d.written.at(-1)!.request_id,
        response: { task_id, output, total_bytes: 42, truncated: true },
      },
    })
  const first = d.turn.taskTail(id)
  const second = d.turn.taskTail(id)
  assert.equal(d.written.length, before + 1)
  assert.deepEqual(d.written.at(-1)?.request, { subtype: 'get_task_output', task_id: 'secret-id' })
  response('isolated output')
  assert.deepEqual(await first, { bytes: 42, output: 'isolated output', truncated: true })
  assert.deepEqual(await first, await second)
  const stale = d.turn.taskTail(id)
  response('wrong output', 'other-task')
  await assert.rejects(stale)
  const sensitive = d.turn.taskTail(id)
  response('token=secretvalue')
  assert.doesNotMatch((await sensitive).output, /secretvalue/)
  const pending = d.turn.taskTail(id)
  emit([])
  response('too late')
  await assert.rejects(pending)
  assert.doesNotMatch(
    JSON.stringify([d.turn.workNow, d.saved]),
    /secret-id|isolated output|wrong output|too late|secretvalue/,
  )
  d.turn.close()
})

test('Claude keeps child replies separate after the parent result and never previews private frames', async (t) => {
  const d = driver('claude', 'native')
  t.after(() => {
    d.dispose?.()
    d.turn.close()
  })
  const system = (subtype: string, fields: Frame = {}) =>
    d.receive({ type: 'system', subtype, session_id: 'native', ...fields })
  system('init')
  const tasks = ['a', 'b'].map((id) => ({
    task_id: id,
    run_id: 'run-' + id,
    task_type: 'local_agent',
    tool_use_id: 'call-' + id,
  }))
  system('background_tasks_changed', { tasks })
  const [a, b] = d.turn.workNow.jobs
  d.receive({ type: 'result', subtype: 'success', result: 'Started', usage: { output_tokens: 4 } })
  const reply = (id: string, text: string, fields: Frame = {}) =>
    d.receive({
      type: 'assistant',
      session_id: 'native',
      parent_tool_use_id: 'call-' + id,
      message: {
        content: [
          { type: 'thinking', thinking: 'hidden' },
          { type: 'text', text },
        ],
      },
      ...fields,
    })
  reply('a', 'stale', { isReplay: true })
  reply('b', 'secret', { isMeta: true })
  reply('c', 'orphan')
  reply('a', 'first')
  reply('b', 'second')
  assert.equal((await d.turn.taskTail(a.id)).output, 'first')
  assert.equal((await d.turn.taskTail(b.id)).output, 'second')
  system('background_tasks_changed', { tasks: tasks.slice(1) })
  system('task_notification', { ...tasks[0], summary: 'hidden', status: 'completed' })
  assert.equal(d.turn.progress.background, 1)
  assert.equal(d.ends.length, 0)
  await assert.rejects(d.turn.taskTail(a.id))
  reply('b', 'finished')
  assert.equal((await d.turn.taskTail(b.id)).output, 'second\nfinished')
  system('task_notification', { ...tasks[1], summary: 'hidden', status: 'completed' })
  const completed = d.saved.filter((row) => row.step?.status === 'completed')
  assert.deepEqual(
    completed.map((row) => row.step?.output),
    ['first', 'second\nfinished'],
  )
  assert.doesNotMatch(JSON.stringify(d.saved), /hidden|stale|secret|orphan/)
})

test('silent Claude MCP and Read tools hold the turn until matching results, with separate native timeouts', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const d = driver('claude', 'native')
  d.turn.startDeadline()
  d.receive({ type: 'system', subtype: 'init', session_id: 'native' })
  const content = ['Read', 'mcp__example__run'].map((id) => ({ type: 'tool_use', id, name: id }))
  d.receive({ type: 'assistant', message: { content } })
  const result = (id: string) =>
    d.receive({
      type: 'user',
      message: {
        content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: 'Tool timed out' }],
      },
    })
  t.mock.timers.tick(91 * 60000)
  result('Read')
  assert.equal(d.turn.progress.executing, 1)
  t.mock.timers.tick(31 * 60000)
  assert.equal(d.turn.stopped, false)
  result('mcp__example__run')
  assert.equal(d.saved.at(-1)?.step?.nativeTimeout, true)
  assert.equal(d.turn.remaining?.idleMs, 1800000)
  d.receive({ type: 'result', is_error: true, result: 'Request timed out at private-source' })
  assert.match(d.ends[0]!, /原生 CLI/)
  assert.doesNotMatch(d.ends[0]!, /private-source/)
  assert.equal(d.turn.timedOut, false)
})

test('Claude native timeouts merge into the continuation settings without replacing approval rules', () => {
  const timing = { ...nativeDefaults, claudeBashMinutes: 30, claudeBashMaxMinutes: 40 }
  const cli = driver('claude', 'original', { nativeTiming: timing, continuation: true })
  const i = cli.args.indexOf('--settings')
  assert.ok(i > 0)
  assert.equal(i, cli.args.lastIndexOf('--settings'))
  assert.deepEqual(JSON.parse(cli.args[i + 1]), {
    permissions: { ask: ['Bash', 'Write', 'Edit'] },
    env: { BASH_DEFAULT_TIMEOUT_MS: '1800000', BASH_MAX_TIMEOUT_MS: '2400000' },
  })
  assert.ok(cli.args.includes('--strict-mcp-config'))
  assert.equal(cli.args[cli.args.indexOf('--permission-prompt-tool') + 1], 'stdio')
  assert.ok(!driver('claude').args.includes('--settings'))
})
