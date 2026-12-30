import assert from 'node:assert/strict'
import { test } from 'node:test'
import { codex } from '../server/runtime/codex.ts'
import { newSession } from '../server/runtime/history/index.ts'
import { privateOpenCodeConfig, privateOpenCodeEnv } from '../server/runtime/private-opencode.ts'
import { turnModels } from '../server/runtime/settings.ts'
import { shareableApproval, Steps } from '../server/runtime/steps.ts'
import { cliQuestion, originalQuestion, titleRequest } from '../server/runtime/title.ts'
import { Turn } from '../server/runtime/turn.ts'
import { privateFixture, until } from './private-dispatch-fixture.ts'

const model = 'auto/deepseek-v4.1-flash-1214'

test('OpenCode 派发通过原生工具请求许可，附注不进入用户记录和普通会话', () => {
  const text = '只执行一次测试命令，执行前先询问。'
  for (const requestTitle of [true, false]) {
    const suffix = requestTitle ? '\n\n' + titleRequest : ''
    const request = cliQuestion({ text, agent: 'opencode', privateTask: true, requestTitle })
    assert.match(request, /原生 shell 工具提交审批请求/)
    assert.equal(originalQuestion(request), text)
    assert.equal(cliQuestion({ text, agent: 'opencode', requestTitle }), text + suffix)
    for (const agent of ['codex', 'claude'] as const) {
      const coding = cliQuestion({ text, agent, privateTask: true, requestTitle })
      assert.match(coding, /不要探查凭据/)
      assert.equal(originalQuestion(coding), text)
      assert.equal(cliQuestion({ text, agent, requestTitle }), text + suffix)
    }
    const review = cliQuestion({
      text,
      agent: 'codex',
      privateTask: true,
      permission: 'read-only',
      requestTitle,
    })
    assert.match(review, /只读评审/)
    assert.equal(originalQuestion(review), text)
  }
})

test('敏感目录在 JSON 转义引号、换行或命令分隔符前仍不可从飞书审批', () => {
  for (const command of ['ls .aws', 'zsh -lc "ls .aws"', 'ls .ssh; pwd', 'ls .env\npwd', 'cat ".netrc"']) {
    assert.equal(shareableApproval('Bash', JSON.stringify({ command })), false)
    const row = new Steps().update('step', { name: 'Bash', input: { command } })
    assert.equal(row?.step?.command, undefined)
    assert.match(row?.step?.input ?? '', /已隐藏/)
  }
  assert.equal(shareableApproval('Bash', JSON.stringify({ command: 'ls shop/checkout.js' })), true)
})

test('本人自然语言评审只允许原生只读会话，不能改用默认写入，会话结果回原私聊一次', async (t) => {
  const request = '帮我 Code Review 一下商城里还没提交的退款改动，看看会不会多退钱。'
  const f = await privateFixture(
    async (job) => {
      const tool = job.readAccess!.dispatch!
      await assert.rejects(tool.call({ agent: 'claude', project: 1, task: 'review' }))
      await assert.rejects(tool.call({ agent: 'codex', project: 1 }))
      await assert.rejects(
        tool.call({
          agent: 'codex',
          project: 1,
          reason: '核对本轮需求与项目测试',
          task: 'review',
          permission: 'default',
        }),
      )
      await tool.call({ agent: 'codex', project: 1, reason: '核对本轮需求与项目测试', task: 'review' })
      return { answer: '等待批准' }
    },
    async (_file, p, out) => {
      assert.equal(p.text, request)
      assert.equal(p.permission, 'read-only')
      assert.equal(p.model, model)
      assert.ok(p.codexGateway)
      out.step('read', { name: 'Bash', status: 'completed', input: { command: 'git diff' } })
      out.finish('answer', '未扣除已退款金额')
      return undefined
    },
    undefined,
    undefined,
    model,
  )
  t.after(f.cleanup)
  f.submit('review', request)
  await until(() => f.cards.length === 1)
  assert.match(f.cards[0].content, /只读代码评审/)
  assert.doesNotMatch(f.cards[0].content, /workspace-write|可能修改项目/)
  assert.equal(f.runtime.index().sessions.length, 0)
  await f.decide(0)
  await until(() => f.texts.length === 2)
  assert.equal(f.runtime.index().sessions[0].permission, 'read-only')
  assert.match(f.texts[1], /未扣除已退款金额/)
})

test('模型只返回文字时原私聊不会显示执行结束，也不会自动续跑', async (t) => {
  const f = await privateFixture(
    async (job) => {
      await job.readAccess!.dispatch!.call({
        agent: 'opencode',
        project: 1,
        reason: '核对本轮需求与项目测试',
        task: 'test',
      })
      return { answer: '等待确认' }
    },
    async (_file, _prompt, out) => {
      out.finish('answer', '是否允许我执行这条命令？')
      return undefined
    },
  )
  t.after(f.cleanup)
  f.submit('text', '请在 egri-playground 执行测试，先询问我。')
  await until(() => f.cards.length === 1)
  await f.decide(0)
  await until(() => f.texts.length === 2)
  assert.match(f.texts[1], /未收到工具执行记录/)
  assert.doesNotMatch(f.texts[1], /执行结束/)
  assert.equal(f.cards.length, 1)
  assert.equal(f.runtime.index().sessions.length, 1)
})

test('未点名 Agent 时个人助手收到实际可用的工具与权限说明，卡片显示模型选择的能力', async (t) => {
  const f = await privateFixture(
    async (job) => {
      const tool = job.readAccess!.dispatch!
      assert.ok(job.system)
      assert.match(job.system, /codex · .*workspace-write/)
      assert.match(job.system, /opencode · .*逐条询问/)
      assert.match(job.system, /claude · .*Read、Edit/)
      assert.doesNotMatch(job.system, /同等条件优先 claude/)
      await tool.call({ agent: 'opencode', project: 1, reason: '核对本轮需求与项目测试', task: 'test' })
      return { answer: '等待本人批准' }
    },
    async () => assert.fail('未批准不能运行'),
  )
  t.after(f.cleanup)
  f.submit('choice', '请在 egri-playground 运行测试，每条 shell 命令都先问我。')
  await until(() => f.cards.length === 1)
  assert.match(f.cards[0].content, /OpenCode/)
  assert.match(f.cards[0].content, /逐条询问/)
  assert.equal((await f.decide(0, 'reject')).toast.type, 'success')
  assert.equal(f.runtime.index().sessions.length, 0)
})

test('不可用的 Agent 不进入候选能力说明和工具参数', async (t) => {
  const f = await privateFixture(
    async (job) => {
      const tool = job.readAccess!.dispatch!
      assert.ok(job.system)
      assert.doesNotMatch(job.system, /opencode · |codex · /)
      assert.doesNotMatch(JSON.stringify(tool.schema.inputSchema), /opencode|codex/)
      await assert.rejects(
        tool.call({ agent: 'opencode', project: 1, reason: '核对本轮需求与项目测试', task: 'test' }),
      )
      await tool.call({ agent: 'claude', project: 1, reason: '核对本轮需求与项目测试', task: 'test' })
      return { answer: '等待本人批准' }
    },
    async () => assert.fail('未批准不能运行'),
    undefined,
    'claude',
  )
  t.after(f.cleanup)
  f.submit('one', '请在 egri-playground 运行一次测试。')
  await until(() => f.cards.length === 1)
  assert.match(f.cards[0].content, /Claude Code/)
  await f.decide(0, 'reject')
})

for (const agent of ['codex', 'opencode'] as const) {
  test(agent + ' 私聊派发按服务端选择网关，启动和工具审批均仅一次，原私聊只收到一份结果', async (t) => {
    const expected = agent === 'codex' ? model : 'gateway/' + model
    const seen: string[] = []
    const f = await privateFixture(
      async (job) => {
        const skill = job.readAccess!.dispatch!
        await assert.rejects(
          skill.call({
            agent,
            project: 1,
            reason: '核对本轮需求与项目测试',
            task: 'test',
            model: 'external',
          }),
        )
        await skill.call({ agent, project: 1, reason: '核对本轮需求与项目测试', task: 'test' })
        return { answer: '等待批准' }
      },
      async (_file, p, out) => {
        assert.ok(p.privateTask)
        assert.equal(p.model, expected)
        assert.equal(!!p.codexGateway, agent === 'codex')
        assert.equal(p.permission, 'default')
        seen.push(p.text)
        const approved = await new Promise<boolean>((resolve) =>
          out.ask('once', agent === 'codex' ? 'Bash' : 'shell', { command: 'echo mark' }, resolve),
        )
        assert.equal(approved, true)
        out.finish('agent', 'private-agent-ok')
        return undefined
      },
      undefined,
      undefined,
      model,
    )
    t.after(f.cleanup)
    const request = '请用 ' + agent + ' 在 egri-playground 执行编程测试'
    f.submit('test', request)
    await until(() => f.cards.length === 1 && f.texts.length === 1)
    assert.ok(f.cards[0].content.includes(model))
    assert.deepEqual(seen, [])
    assert.equal((await f.decide(0)).toast.type, 'success')
    await until(() => f.cards.length === 2)
    assert.match(f.cards[1].content, /echo mark/)
    assert.equal((await f.decide(1)).toast.type, 'success')
    await until(() => f.texts.length >= 2 && f.hub.outbox?.pending().length === 0)
    assert.equal((await f.decide(1)).toast.type, 'warning')
    assert.deepEqual(seen, [request])
    assert.equal(f.runtime.index().sessions[0].model, expected)
    assert.equal(f.texts.filter((x) => x.includes('private-agent-ok')).length, 1)
    assert.equal(
      f.store.db.prepare('select source from runtime_approval_audit').get()?.source,
      'feishu-card',
    )
  })
}

test('Codex 只有该派发会话的对应模型使用本机网关，原生确认不一致时绝不发送任务', () => {
  const s = newSession({ agent: 'codex', directory: '/tmp' })
  s.model = model
  const normal = turnModels(s, 'test', true)
  s.codexGatewayModel = model
  const routed = turnModels(s, 'test', true)
  s.model = 'another'
  assert.equal(turnModels(s, 'test', true).codexGateway, undefined)
  const turn = new Turn({ native() {}, save() {}, event() {} })
  const sent: unknown[] = []
  let error: string | undefined
  const channel = {
    ...turn.output,
    write: (frame: unknown) => sent.push(frame),
    done: (msg?: string) => {
      error = msg
    },
  }
  const prompt = { agent: 'codex' as const, directory: '/tmp', permission: 'default', text: 'private' }
  try {
    assert.doesNotMatch(codex({ ...prompt, ...normal }, channel).args.join(' '), /gateway/)
    const cli = codex({ ...prompt, ...routed }, channel)
    assert.ok(cli.args.includes('model_provider="egri_gateway"'))
    cli.receive({
      id: 2,
      result: {
        thread: { id: 'thread' },
        sandbox: { type: 'workspaceWrite' },
        approvalPolicy: 'untrusted',
        model,
        modelProvider: 'openai',
      },
    })
    assert.match(error ?? '', /Gateway/)
    assert.deepEqual(sent, [])
  } finally {
    turn.close()
  }
})

test('OpenCode 私聊收紧全局 allow，项目禁止优先，绝不把供应商密钥复制到子进程覆盖参数', () => {
  const deny = { action: 'shell', resource: 'git push *', effect: 'deny' }
  const providers = {
    gateway: { settings: { baseURL: 'http://127.0.0.1:3425/v1', apiKey: 'placeholder' } },
  }
  const layers = [
    {
      type: 'document',
      info: { providers, permissions: [{ action: '*', resource: '*', effect: 'allow' }] },
    },
    { type: 'directory' },
    { type: 'document', info: { permissions: [deny] } },
  ]
  const value = privateOpenCodeConfig(layers, 'gateway/' + model)
  assert.doesNotMatch(value, /placeholder|allow/)
  const rules = JSON.parse(value).permissions
  assert.equal(rules[0].effect, 'ask')
  assert.equal(rules[1].action, 'edit')
  assert.deepEqual(rules.at(-1), deny)
  providers.gateway.settings.baseURL = 'https://other.invalid/v1'
  assert.throws(() => privateOpenCodeConfig(layers, 'gateway/' + model))
  assert.throws(() => privateOpenCodeConfig([], 'gateway/' + model))
})

test('OpenCode 私聊禁用独立标题请求，启动时即选派发模型，不继承其他标题模型', () => {
  const target = 'gateway/' + model
  const config = JSON.parse(
    privateOpenCodeConfig(
      [
        {
          type: 'document',
          info: {
            model: 'another/default',
            providers: { gateway: { settings: { baseURL: 'http://127.0.0.1:3425/v1' } } },
            agents: { title: { model: 'another/title' } },
          },
        },
      ],
      target,
    ),
  )
  assert.equal(config.model, target)
  assert.deepEqual(config.agents.title, { model: target, disabled: true })
  assert.doesNotMatch(JSON.stringify(config), /another/)
  assert.deepEqual(JSON.parse(privateOpenCodeConfig([])).agents.title, { disabled: true })
})

test('OpenCode 私聊不覆盖未能核对的原生权限', async () => {
  const permissions = [{ action: 'shell', resource: '*', effect: 'allow' }]
  for (const info of [
    { agents: { build: { permissions } } },
    { permission: 'deny' },
    { permissions: [{ effect: 'unknown' }] },
  ])
    assert.throws(() => privateOpenCodeConfig([{ type: 'document', info }]))
  await assert.rejects(
    privateOpenCodeEnv(
      'unused',
      '/tmp',
      { OPENCODE_CONFIG_CONTENT: '{}' },
      undefined,
      new AbortController().signal,
    ),
    /inline config/,
  )
})
