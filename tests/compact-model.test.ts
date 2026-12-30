import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { test, type TestContext } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { Store, secret } from '../server/store.ts'
import { Runtime } from '../server/runtime/manager.ts'
import type { Prompt, NativeAgent } from '../server/runtime/protocol.ts'
import { turnModels } from '../server/runtime/settings.ts'
import { claude } from '../server/runtime/claude.ts'
import { Turn } from '../server/runtime/turn.ts'

const base = 'test/main'
const alternate = 'test/compact-1214[1m]'
const directory = realpathSync(tmpdir())

function setup(t: TestContext) {
  const store = new Store(':memory:', secret())
  const inputs: Prompt[] = []
  const runtime = new Runtime(store, {
    roots: [directory],
    files: { claude: 'test', codex: 'test', opencode: 'test' },
    run: async (_, p, out) => {
      inputs.push(p)
      out.native(p.nativeId ?? 'native-' + inputs.length)
      if (p.manualCompact || p.text === '自动压缩') {
        out.compact?.({ state: 'running', retries: 0 })
        if (p.text === '/compact 失败') {
          out.compact?.({ state: 'failed', reason: '上游拒绝', retries: 0 })
          return '上游拒绝'
        }
        if (p.text !== '/compact 未确认') out.compact?.({ state: 'completed', retries: 0 })
      }
      if (!p.manualCompact) out.finish('end', '完成')
      return undefined
    },
  })
  t.after(async () => {
    await runtime.shutdown()
    store.db.close()
  })
  const create = (agent: NativeAgent = 'claude') =>
    (runtime.request({ op: 'spawn', agent, id: 'local', directory, model: base }) as { id: string }).id
  const send = async (id: string, text: string, fields: object = {}) => {
    await runtime.request({ op: 'send', id, text, ...fields })
    await tick()
    return runtime.detail(id)
  }
  const change = (id: string, value: string, field = 'compactModel') =>
    runtime.request({ op: 'change', id, field, value })
  return { runtime, store, inputs, create, send, change }
}

test('新建 Claude 会话即保存压缩模型，普通请求继续使用主模型和原思考强度', async (t) => {
  const { runtime, inputs, send, change } = setup(t)
  const request = {
    op: 'spawn',
    id: 'local',
    agent: 'claude',
    directory,
    model: base,
    effort: 'high',
    compactModel: alternate,
  }
  for (const agent of ['codex', 'opencode'])
    assert.throws(() => runtime.request({ ...request, agent }), /不支持单独设置/)
  for (const compactModel of ['--help', 'https://invalid', 'sk-abcdefghijklmnop'])
    assert.throws(() => runtime.request({ ...request, compactModel }), /压缩模型 ID/)
  assert.throws(() => runtime.request(request, () => {}, 'feishu'), /工作台/)
  assert.equal(runtime.index().sessions.length, 0)
  const { id } = runtime.request(request) as { id: string }
  assert.equal(runtime.index().sessions[0].compactModel, alternate)
  assert.equal(inputs.length, 0)
  await send(id, '准备上下文')
  await send(id, '/compact', { expectedCompactModel: alternate })
  await send(id, '继续')
  assert.deepEqual(
    inputs.map((p) => [p.model, p.effort]),
    [
      [base, 'high'],
      [alternate, undefined],
      [base, 'high'],
    ],
  )
  change(id, '')
  await send(id, '/compact', { expectedCompactModel: base })
  assert.equal(inputs.at(-1)?.model, base)
})

test('Claude 按会话选择手动压缩模型，沿用原生会话，普通对话、自动压缩和账单互不混淆', async (t) => {
  const { create, send, change, runtime, store, inputs } = setup(t)
  const id = create(),
    other = create()
  change(id, 'high', 'effort')
  const primary = await send(id, '检查说明')
  await send(other, '第二个会话')
  change(id, alternate)
  assert.equal(runtime.detail(id).session.effort, 'high')
  assert.equal(runtime.detail(other).session.compactModel, undefined)
  const result = await send(id, '/compact 只保留关键决定', { expectedCompactModel: alternate })
  const cmd = inputs.at(-1)!
  assert.equal(cmd.model, alternate)
  assert.equal(cmd.manualCompact, true)
  assert.equal(cmd.schedule, undefined)
  assert.equal(cmd.effort, undefined)
  assert.equal(cmd.requestTitle, undefined)
  assert.equal(cmd.nativeId, primary.session.nativeId)
  assert.equal(result.compaction?.model, alternate)
  assert.equal(result.session.model, base)
  assert.equal(result.session.effort, 'high')
  assert.equal(result.compaction?.state, 'completed')
  assert.equal(
    store.db
      .prepare('select count(*) n from calls where session=? and model=? and state=?')
      .get(id, alternate, 'done')!.n,
    1,
  )
  assert.equal((await send(other, '/compact')).compaction?.model, base)
  const automatic = await send(id, '自动压缩')
  assert.equal(automatic.compaction?.model, base)
  assert.equal(inputs.at(-1)?.model, base)
  assert.equal(inputs.at(-1)?.effort, 'high')
  assert.equal(inputs.at(-1)?.nativeId, primary.session.nativeId)
  for (const text of ['请解释 /compact', '/compact-more', '/compactify']) {
    await send(id, text)
    assert.equal(inputs.at(-1)?.model, base)
    assert.ok(!inputs.at(-1)?.manualCompact)
  }
  const s = automatic.session
  assert.equal(turnModels({ ...s, agent: 'claude' }, '/compact', false).model, base)
  change(id, 'test/main2', 'model')
  assert.equal((await send(id, '/compact')).compaction?.model, alternate)
  change(id, '')
  assert.equal((await send(id, '/compact')).compaction?.model, 'test/main2')
})

test('压缩失败或缺少成功事件时不重放旧任务、不回退主模型，不改变配置', async (t) => {
  const { create, send, change, inputs, store } = setup(t)
  const id = create()
  await send(id, '任务甲')
  change(id, alternate)
  for (const text of ['/compact 失败', '/compact 未确认']) {
    const d = await send(id, text)
    assert.equal(d.messages.at(-1)?.role, 'error')
    assert.equal(d.session.model, base)
    assert.equal(d.compaction?.model, alternate)
    assert.equal(d.session.compactModel, alternate)
  }
  assert.deepEqual(
    inputs.map((p) => p.text),
    ['任务甲', '/compact 失败', '/compact 未确认'],
  )
  assert.equal(
    store.db.prepare("select count(*) n from calls where state='failed' and model=?").get(alternate)!.n,
    2,
  )
})

test('其他 Agent、过期设置、空会话及非网页改配置都不会把内容交给压缩模型', async (t) => {
  const { create, change, runtime, send, inputs } = setup(t)
  for (const agent of ['codex', 'opencode'] as const)
    assert.throws(() => change(create(agent), alternate), /不支持/)
  const id = create()
  assert.throws(() => runtime.request({ op: 'send', id, text: '/compact' }), /还没有原生上下文/)
  assert.throws(() => change(id, 'https://example.org'), /模型 ID/)
  assert.throws(
    () =>
      runtime.request({ op: 'change', id, field: 'compactModel', value: alternate }, () => {}, 'feishu'),
    /工作台/,
  )
  await send(id, '原始对话')
  change(id, alternate)
  assert.throws(
    () => runtime.request({ op: 'send', id, text: '/compact', expectedCompactModel: base }),
    /压缩模型已变化/,
  )
  assert.throws(
    () => runtime.request({ op: 'send', id, text: '/compact', imageIds: [crypto.randomUUID()] }),
    /图片/,
  )
  assert.equal(inputs.length, 1)
})

test('手动压缩进程仅恢复原会话，不挂接工具或接收插入本轮的普通指令', () => {
  const t = new Turn({ event() {}, save() {}, native() {} })
  const writes: object[] = []
  const adapter = claude(
    {
      agent: 'claude',
      directory,
      text: '/compact',
      manualCompact: true,
      nativeId: 'abc',
      model: alternate,
    },
    { ...t.output, write: (m) => writes.push(m), done() {} },
  )
  const args = adapter.args
  assert.equal(args[args.indexOf('--resume') + 1], 'abc')
  assert.equal(args[args.indexOf('--model') + 1], alternate)
  assert.equal(args[args.indexOf('--tools') + 1], '')
  assert.ok(!args.includes('--replay-user-messages'))
  adapter.start()
  adapter.receive({ type: 'system', subtype: 'init', session_id: 'abc' })
  assert.equal(t.steering.mode, undefined)
  assert.equal(writes.length, 1)
  assert.match(JSON.stringify(writes), /\/compact/)
  t.close()
})
