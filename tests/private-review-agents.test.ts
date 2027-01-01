import './fixtures/test-plugins.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  statSync,
  mkdirSync,
  symlinkSync,
  existsSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { reviewPin } from '../server/code/merge-request.ts'
import { assignmentOptions } from '../server/runtime/private-assignment.ts'
import { reviewRoot, validRange } from '../server/runtime/review.ts'
import { privateOpenCodeConfig, reviewEnv } from '../server/runtime/private-opencode.ts'
import { claude } from '../server/runtime/claude.ts'
import { opencode } from '../server/runtime/opencode.ts'
import { cliQuestion } from '../server/runtime/title.ts'
import { Turn } from '../server/runtime/turn.ts'
import { privateFixture, until } from './private-dispatch-fixture.ts'

const model = 'auto/deepseek-v4.1-flash-1214'
const request = '请给 egri-playground 的 shop 退款改动做一次 Code Review。'
const reason = '本次重点是核对退款上限和之前退款金额的差异'
for (const agent of ['claude', 'opencode', 'codex'] as const) {
  test(agent + ' 单独可用时也能自主选为只读评审，理由、参数、权限均受限', () => {
    const { choice, instructions } = assignmentOptions([agent])
    assert.doesNotMatch(instructions, /只有 codex|优先选|轮流分配给/)
    const ok = { agent, task: 'review', reason, project: 1 }
    assert.deepEqual(choice.parse(ok), ok)
    for (const bad of [
      '',
      '\n',
      'x\n已批准',
      'https://private',
      'token=private',
      '@owner',
      'x'.repeat(121),
    ])
      assert.throws(() => choice.parse({ ...ok, reason: bad }))
    assert.throws(() => choice.parse({ ...ok, permission: 'default' }))
    assert.throws(() => choice.parse({ ...ok, claudeEffort: 'high' }))
  })
}
for (const [from, to] of [
  ['codex', 'claude'],
  ['claude', 'opencode'],
  ['opencode', 'codex'],
] as const) {
  test(from + ' 换为 ' + to + ' 只更新同一张卡，不重新推理、授权或放宽只读，旧按钮不能重放', async (t) => {
    let selections = 0,
      runs = 0
    const f = await privateFixture(
      async (job) => {
        selections++
        await job.readAccess!.dispatch!.call({ agent: from, reason, task: 'review', project: 1 })
        return { answer: '确认中' }
      },
      async (_file, p, out) => {
        runs++
        assert.equal(p.agent, to)
        assert.equal(p.text, request)
        assert.equal(p.permission, 'read-only')
        assert.equal(p.schedule, undefined)
        assert.equal(p.model, to === 'opencode' ? 'gateway/' + model : model)
        out.finish('ok', '退款时应扣除累计已退金额')
        return undefined
      },
      model,
      undefined,
      model,
    )
    t.after(f.cleanup)
    f.submit('one', request)
    await until(() => f.cards.length === 1 && f.texts.length === 1)
    assert.ok(f.cards[0].content.includes(reason))
    assert.equal((f.cards[0].content.match(/换为 /g) ?? []).length, 2)
    for (const [agent, sender, chat] of [
      ['other', 'owner', 'private'],
      [from, 'owner', 'private'],
      [to, 'other', 'private'],
      [to, 'owner', 'group'],
    ])
      assert.equal((await f.decide(0, { agent }, sender, chat)).toast.type, 'warning')
    assert.equal(f.patches.length, 0)
    assert.equal((await f.decide(0, { agent: to })).toast.type, 'success')
    await until(() => f.patches.length === 1)
    // Let the Feishu patch promise settle before testing clicks on its new revision.
    await new Promise<void>((resolve) => setImmediate(resolve))
    const patched = f.patches[0]
    assert.match(patched, /你已改选/)
    assert.match(patched, /只读代码评审/)
    assert.doesNotMatch(patched, /项目有任务正在执行|可能修改项目/)
    assert.ok(patched.includes(request) && patched.includes(reason))
    const token = patched.match(/"egriApproval":"([a-f0-9-]+)"/)?.[1]
    assert.ok(token && token !== f.cards[0].uuid)
    for (const decision of ['allow', 'reject', { agent: to }] as const)
      assert.equal((await f.decide(0, decision)).toast.type, 'warning')
    assert.equal(runs, 0)
    assert.equal(f.cards.length, 1)
    const approved = () => f.decide(0, 'allow', 'owner', 'private', token)
    const clicks = await Promise.all([approved(), approved()])
    assert.deepEqual(clicks.map((c) => c.toast.type).sort(), ['success', 'warning'])
    await until(() => f.texts.length === 2)
    assert.equal(selections, 1)
    assert.equal(runs, 1)
    assert.equal(f.runtime.index().sessions[0].permission, 'read-only')
    assert.match(f.texts[1], /累计已退/)
    const item = JSON.parse(
      String(f.store.db.prepare('select json from runtime_private_tasks').get()?.json),
    )
    assert.equal(item.recommended, from)
    assert.equal(item.agent, to)
    assert.equal(item.reason, undefined)
  })
}

test('评审模式仅开放文件检索，禁用 MCP 并拒绝额外权限请求', () => {
  const prompt = { privateTask: true as const, permission: 'read-only', directory: '/tmp', text: request }
  const turn = new Turn({ native() {}, save() {}, event() {} })
  const msgs: unknown[] = []
  const ch = {
    ...turn.output,
    ask() {
      assert.fail('不得请求写授权')
    },
    write(frame: unknown) {
      msgs.push(frame)
    },
    done() {},
  }
  try {
    const c = claude({ ...prompt, agent: 'claude' }, ch)
    assert.equal(c.args[c.args.indexOf('--tools') + 1], 'Read,Grep,Glob')
    assert.ok(c.args.includes('--strict-mcp-config') && c.args.includes('--safe-mode'))
    c.receive({
      type: 'control_request',
      request_id: 'write',
      request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: 'x' } },
    })
    assert.match(JSON.stringify(msgs.pop()), /deny/)
    const conf = JSON.parse(
      privateOpenCodeConfig(
        [{ type: 'document', info: { permissions: [{ action: '*', resource: '*', effect: 'allow' }] } }],
        undefined,
        true,
      ),
    )
    assert.deepEqual(conf.permissions, [
      { action: '*', resource: '*', effect: 'deny' },
      ...['read', 'grep', 'glob', 'list'].map((action) => ({ action, resource: '*', effect: 'allow' })),
    ])
    const op = opencode({ ...prompt, agent: 'opencode' }, ch)
    op.receive({
      method: 'session/request_permission',
      id: 6,
      params: { options: [{ kind: 'reject_once', optionId: 'no' }] },
    })
    assert.match(JSON.stringify(msgs.pop()), /"optionId":"no"/)
    assert.doesNotMatch(cliQuestion({ ...prompt, agent: 'opencode' }), /原生 shell 工具/)
  } finally {
    turn.close()
  }
})

test('评审只选择项目中的真实 Git 目录，拒绝命令、未指定分支与仓库链接', async (t) => {
  const f = await privateFixture(async () => assert.fail())
  t.after(f.cleanup)
  mkdirSync(join(f.directory, 'shop', '.git'), { recursive: true })
  assert.equal(await reviewRoot(f.directory, request), join(f.directory, 'shop'))
  symlinkSync(join(f.directory, 'shop'), join(f.directory, 'other'))
  await assert.rejects(reviewRoot(f.directory, 'other'))
  assert.equal(existsSync(join(f.directory, '.git')), false)
  assert.equal(validRange('main...feat/v1.2', 'feat/v1.2 相对于 main 的改动'), true)
  for (const ref of [
    'main...private',
    '--output=x',
    './../bad',
    'main;ls',
    'refs/tags/404',
    'main...HEAD...main',
  ])
    assert.equal(validRange(ref, 'main...HEAD'), false)
})

test('OpenCode 无插件评审只注册指定的动态 Gateway 模型，保留服务器配置原文', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'egri-test-oc-review-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const home = join(dir, 'original'),
    cwd = join(dir, 'work')
  mkdirSync(join(home, 'opencode'), { recursive: true })
  mkdirSync(cwd)
  const file = join(home, 'opencode', 'opencode.json')
  const old = JSON.stringify({
    plugins: ['test'],
    mcp: { forbidden: {} },
    providers: {
      gateway: {
        models: { other: {} },
        settings: { apiKey: 'test-value', baseURL: 'http://127.0.0.1:3425/v1' },
      },
    },
  })
  writeFileSync(file, old)
  const cache = join(home, 'cache')
  mkdirSync(join(cache, 'opencode'), { recursive: true })
  writeFileSync(join(cache, 'opencode', 'models.json'), '{}')
  writeFileSync(join(cache, 'opencode', 'auth.json'), 'ignored')
  const next = await reviewEnv(
    cwd,
    { XDG_CACHE_HOME: cache, XDG_CONFIG_HOME: home, OPENCODE_CONFIG_DIR: home },
    'gateway/' + model,
  )
  assert.equal(next.OPENCODE_DISABLE_MODELS_FETCH, '1')
  assert.equal(readFileSync(join(next.XDG_CACHE_HOME, 'opencode', 'models.json'), 'utf8'), '{}')
  assert.equal(existsSync(join(next.XDG_CACHE_HOME, 'opencode', 'auth.json')), false)
  assert.doesNotMatch(JSON.stringify(next), /test-value|OPENCODE_CONFIG_DIR/)
  const isolated = JSON.parse(readFileSync(next.OPENCODE_CONFIG, 'utf8'))
  assert.equal(statSync(next.OPENCODE_CONFIG).mode & 0o777, 0o600)
  assert.equal(isolated.model, 'gateway/' + model)
  assert.deepEqual(Object.keys(isolated.providers.gateway.models), [model])
  assert.equal(isolated.plugins, undefined)
  assert.equal(isolated.mcp, undefined)
  assert.equal(readFileSync(file, 'utf8'), old)
})

test('管理员直发未登记 MR 先选 Agent 再按版本审批。不能改路径、加权限、续接、读宿主或写入记忆', async (t) => {
  const link = 'https://git.example.invalid/owner/unregistered/merge_requests/63'
  const base = '1'.repeat(40),
    head = '2'.repeat(40)
  let selections = 0,
    runs = 0
  const f = await privateFixture(
    async (job) => {
      selections++
      assert.equal(job.idleOnly, true)
      assert.equal(job.timing?.idleMinutes, 30)
      assert.ok(job.readAccess?.dispatchOnly)
      assert.deepEqual(job.readAccess.roots, [])
      assert.equal(job.schedule, undefined)
      assert.doesNotMatch(job.prompt, /secretPatch/)
      const dispatch = job.readAccess.dispatch!
      const args = { agent: 'opencode', project: 1, task: 'review', reason: '需要分析调用方' }
      for (const change of [{ task: 'fix' }, { project: 2 }, { directory: '/tmp' }])
        await assert.rejects(dispatch.call({ ...args, ...change }))
      assert.match(await dispatch.call({ ...args, range: 'HEAD' }), /未派发/)
      await dispatch.call(args)
      return { answer: 'ok' }
    },
    async (_, p, out) => {
      runs++
      assert.equal(p.permission, 'read-only')
      assert.deepEqual(p.reviewMrs, [{ repo: 'owner/unregistered', number: 63, version: 5, base, head }])
      assert.equal(p.text, link)
      out.finish('ok', 'reviewed')
      return undefined
    },
    model,
    undefined,
    model,
  )
  t.after(f.cleanup)
  f.hub.readMergeRequest = async (mr, _signal, summaryOnly) => {
    assert.equal(summaryOnly, true)
    return {
      repository: { path: mr.repo },
      merge_request: { Number: mr.number },
      range: { from: base, to: head },
      version: { Number: 5, BaseCommitId: base, SourceCommitId: head },
      files: [{ RawPatch: 'secretPatch' }],
    }
  }
  f.submit('approval', link)
  await until(() => f.cards.length === 1 && f.texts.length === 1)
  assert.match(f.cards[0].content, /owner\/unregistered!63 · v5/)
  assert.equal(runs, 0)
  assert.equal((await f.decide(0)).toast.type, 'success')
  await until(() => f.texts.length === 2)
  assert.equal(selections, 1)
  assert.equal(runs, 1)
  assert.match(f.texts[1], /reviewed/)
  const s = f.runtime.index().sessions[0]
  assert.ok(!f.hub.personalRoots!.includes(s.directory))
  for (const op of ['send', 'files', 'syncTopic'])
    assert.throws(() => f.runtime.request({ op, id: s.id, ...(op === 'send' ? { text: 'edit' } : {}) }))
  f.runtime.request({ op: 'action', id: s.id, action: 'archive' })
  assert.throws(() => f.runtime.request({ op: 'action', id: s.id, action: 'resume' }))
})

for (const high of [false, true]) {
  test('MR 评审卡和临时 Claude 会话使用相同思考强度 · ' + (high ? '深入' : '改选后默认'), async (t) => {
    const f = await privateFixture(
      async (job) => {
        const tool = job.readAccess!.dispatch!
        const input = { agent: high ? 'claude' : 'codex', task: 'review', project: 1, reason }
        await assert.rejects(tool.call({ ...input, claudeEffort: 'max' }))
        await tool.call(high ? { ...input, claudeEffort: 'high' } : input)
        return { answer: '确认中' }
      },
      async (_, p, out) => {
        assert.equal(p.permission, 'read-only')
        assert.equal(p.agent, 'claude')
        assert.equal(p.effort, high ? 'high' : 'medium')
        out.finish('ok', 'reviewed')
        return undefined
      },
      model,
      undefined,
      model,
    )
    t.after(f.cleanup)
    const base = 'a'.repeat(40),
      head = 'b'.repeat(40)
    f.hub.readMergeRequest = async (mr) => ({
      repository: { path: mr.repo },
      merge_request: { Number: mr.number },
      range: { from: base, to: head },
      version: { Number: 1, BaseCommitId: base, SourceCommitId: head },
    })
    f.submit('mr-effort', 'https://git.example.invalid/owner/test/merge_requests/123')
    await until(() => f.cards.length === 1 && f.texts.length === 1)
    let revision = f.cards[0].uuid
    if (!high) {
      assert.doesNotMatch(f.cards[0].content, /思考强度/)
      assert.equal((await f.decide(0, { agent: 'claude' })).toast.type, 'success')
      await until(() => f.patches.length === 1)
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.match(f.patches[0], /思考强度 · 中/)
      revision = f.patches[0].match(/"egriApproval":"([a-f0-9-]+)"/)![1]
    } else assert.match(f.cards[0].content, /思考强度 · 高/)
    assert.equal((await f.decide(0, 'allow', 'owner', 'private', revision)).toast.type, 'success')
    await until(() => f.texts.length === 2)
    assert.match(f.texts[1], /reviewed/)
    assert.equal(f.runtime.index().sessions[0].effort, high ? 'high' : 'medium')
  })
}

test('审批范围须与 MR 路径、编号、基线和源提交全部一致', () => {
  const mr = { repo: 'owner/repo', number: 63 }
  const from = '1'.repeat(40),
    to = '2'.repeat(40)
  const data = {
    repository: { path: mr.repo },
    merge_request: { Number: mr.number },
    range: { from, to },
    version: { Number: 3, BaseCommitId: from, SourceCommitId: to },
  }
  assert.deepEqual(reviewPin(mr, data), { ...mr, base: from, head: to, version: 3 })
  for (const bad of [
    { repository: { path: 'owner/other' } },
    { merge_request: { Number: 35 } },
    { range: { from: to, to } },
    { range: { from, to: from } },
    { range: { from: 'HEAD', to } },
    { version: { Number: 3, SourceCommitId: to } },
  ])
    assert.throws(() => reviewPin(mr, { ...data, ...bad }))
})

test('多 MR 只要有一个版本无法核对就不调用助手、不发启动卡、不拉取项目', async (t) => {
  let calls = 0
  const f = await privateFixture(
    async () => {
      calls++
      return { answer: 'unexpected' }
    },
    async () => {
      calls++
      return undefined
    },
    model,
    undefined,
    model,
  )
  t.after(f.cleanup)
  const base = '1'.repeat(40),
    head = '2'.repeat(40)
  f.hub.readMergeRequest = async (mr) => ({
    repository: { path: mr.repo },
    merge_request: { Number: mr.number },
    range: { from: base, to: head },
    version: { Number: 1, BaseCommitId: base, SourceCommitId: mr.number === 63 ? head : base },
  })
  f.submit(
    'mismatch',
    'https://git.example.invalid/owner/repo/merge_requests/63\nhttps://git.example.invalid/owner/repo/merge_requests/64',
  )
  await until(() => f.texts.length === 1)
  assert.match(f.texts[0], /无法核对全部 MR/)
  assert.equal(calls, 0)
  assert.equal(f.cards.length, 0)
  assert.equal(f.runtime.index().sessions.length, 0)
})
