import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { mkdtempSync, realpathSync, rmSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Store, secret } from '../server/store.ts'
import { Hub } from '../server/hub.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { appFor } from '../server/app.ts'
import { privateFixture, until } from './private-dispatch-fixture.ts'
import type { Execute } from '../server/runtime/execute.ts'
const goal = '在 shop 中修复折扣计算，20 元打折后应为 18 元'
const intent = {
  egriTask: 'develop',
  title: '折扣计算',
  acceptance: '打九折后为 18 元',
  agent: 'claude',
  project: 'shop',
}
const edit = (out: Parameters<Execute>[2]) => {
  out.step('e', { name: 'Edit', input: { file_path: 'shop.ts' }, status: 'completed' })
  out.finish('a', '已修复计算')
}
const check = (out: Parameters<Execute>[2], passed: boolean) => {
  out.step('s', {
    name: 'Bash',
    input: { command: 'npm test' },
    output: passed ? 'OK' : 'expected 18',
    status: passed ? 'completed' : 'failed',
  })
  out.finish(
    'a',
    (passed ? '已修复，实测 18 元' : '折扣仍不正确') +
      '\n<egri-check>' +
      JSON.stringify({ result: passed ? 'passed' : 'failed', tests: ['npm test'] }) +
      '</egri-check>',
  )
}
function setup(t: TestContext, run: Execute, request = goal) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'egri-dev-')))
  const directory = join(root, 'shop')
  mkdirSync(directory)
  const store = new Store(':memory:', secret()),
    hub = new Hub(store)
  hub.personalRoots = [directory]
  let calls = 0
  hub.personal = async () => {
    calls++
    return { assistantCalls: { egri_task: intent } }
  }
  const admin = store.accounts.get('admin')!
  const bot = hub.saveBot(admin, {
    id: '',
    name: '助手',
    enabled: true,
    users: [],
    prompt: '',
    skills: [],
    rules: [],
    backend: 'personal',
    model: 'auto/deepseek-v4.1-flash-1214',
  })
  const runtime = new Runtime(store, { roots: [directory], files: { claude: 'stub' }, run })
  const app = appFor(hub, { runtime })
  t.after(async () => {
    await app.close()
    store.db.close()
    rmSync(root, { recursive: true, force: true })
  })
  const s = hub.create(admin, { bot: bot.id })
  const cookies = { egri_native: store.ticket('admin') }
  const feed = async () =>
    (await app.inject({ url: '/api/task-followup?source=' + s.id, cookies })).json().items
  hub.post(s, request)
  const notices = async () => (await app.inject({ url: '/api/task-notices', cookies })).json().items
  return { store, hub, s, runtime, feed, notices, bot, calls: () => calls, work: () => store.work.all()[0] }
}
test('本人网页直接派发，验证失败、修复、复验、回传一次，原需求和权限不变', async (t) => {
  let n = 0
  const f = setup(t, async (_, p, out) => {
    n++
    assert.equal(p.permission, 'default')
    assert.ok(p.text.includes(goal))
    if (n === 3) assert.ok(p.text.includes('折扣仍不正确'))
    if (n % 2) edit(out)
    else check(out, n === 4)
  })
  await until(() => !!f.work()?.closed)
  assert.equal(n, 4)
  assert.equal(f.calls(), 1)
  assert.deepEqual(
    f.work().previous?.map((p) => p.stage),
    ['develop', 'verify', 'develop'],
  )
  assert.equal(f.work().previous?.[1].verification, 'failed')
  assert.equal((await f.feed())[0].response, '已修复，实测 18 元')
  assert.ok(f.store.sessions.get(f.s.id)?.tasks?.[0].done)
  assert.ok(!JSON.stringify(f.store.history(f.s.id)).includes('实测'))
  assert.equal(f.store.ledger.report('dev').today.n, 4)
})
test('本人私聊首次授权前不启动，验证失败后自动修复并只回一次，无真实平台', async (t) => {
  let n = 0
  const f = await privateFixture(
    async (job) => {
      await job.readAccess!.dispatch!.call({
        agent: 'claude',
        task: 'fix',
        project: 1,
        reason: '依据实际折扣需求修改和验证',
      })
      return { answer: '申请启动' }
    },
    async (_, p, out) => {
      n++
      if (n % 2) edit(out)
      else check(out, n === 4)
    },
  )
  t.after(f.cleanup)
  f.submit('discount', goal.replace('shop', 'egri-playground'))
  await until(() => f.cards.length === 1 && f.texts.length === 1)
  assert.equal(n, 0)
  await f.decide(0)
  await until(() => f.texts.length >= 2)
  assert.equal(n, 4)
  assert.equal(f.cards.length, 1)
  assert.equal(f.texts.length, 2)
  assert.match(f.texts[1], /实测 18 元/)
  assert.doesNotMatch(f.texts[1], /egri-check|仍不正确/)
})
test('模型自报通过无实际验证证据时不得自动关闭', async (t) => {
  let n = 0
  const f = setup(t, async (_, p, out) => {
    if (++n === 1) edit(out)
    else out.finish('a', '一切正常\n<egri-check>{"result":"passed","tests":["npm test"]}</egri-check>')
  })
  await until(() => !!f.work()?.blocker)
  assert.equal(n, 2)
  assert.equal(f.work().closed, undefined)
  assert.equal((await f.feed())[0].phase, 'blocked')
  assert.equal((await f.notices())[0].label, '缺少有效的验证记录')
})
test('相同证据持续失败时停止，不循环花费', async (t) => {
  let n = 0
  const f = setup(t, async (_file, _p, out) => {
    if (++n % 2) edit(out)
    else check(out, false)
  })
  await until(() => !!f.work()?.blocker)
  assert.equal(n, 4)
  assert.match(f.work().blocker!, /同一问题/)
  assert.equal(f.work().blockerReason, 'repeat')
  assert.equal((await f.notices())[0].label, '修复后验证仍未通过')
})
test('未明确项目名即使模型提交开发动作也不启动', async (t) => {
  const f = setup(t, async () => assert.fail('错误派发'), '请在 workshop 中修复折扣')
  await until(() => !f.store.sessions.get(f.s.id)?.job)
  assert.equal(f.work(), undefined)
  assert.equal(f.runtime.index().sessions.length, 0)
})
for (const mode of ['reject', 'revoke', 'stop'] as const) {
  test('在待授权时 ' + mode + ' 不继续执行或自动回传成功', async (t) => {
    let calls = 0,
      executed = false
    const f = setup(t, async (_, p, out, signal) => {
      calls++
      const granted = await new Promise<boolean>((resolve) => {
        signal.addEventListener('abort', () => resolve(false), { once: true })
        out.ask('tool', 'Bash', { command: 'npm test' }, resolve)
      })
      if (granted) executed = true
    })
    await until(() => !!f.work() && !!f.runtime.approvals(f.work().target!).length)
    const id = f.work().target!
    const request = f.runtime.approvals(id)[0].id
    if (mode === 'revoke') {
      f.store.bots.put({ ...f.store.bots.get(f.bot.id)!, privateTools: false })
      assert.throws(() => f.runtime.request({ op: 'decide', id, request, allow: true }), /授权/)
    } else if (mode === 'stop') {
      await f.runtime.request({ op: 'action', action: 'abort', id })
    } else await f.runtime.request({ op: 'decide', id, request, allow: false })
    await until(() => !!f.work()?.blocker)
    assert.ok(!executed && !f.work().closed && !f.work().reply)
    assert.equal(calls, 1)
    assert.equal(f.runtime.approvals(id).length, 0)
  })
}
for (const mode of [
  'mismatch',
  'failure',
  'diagnostic',
  'duplicate',
  'background',
  'decision',
  'execute',
  'wrapped',
  'extra',
] as const) {
  test('复验命令与结论核对 ' + mode, async (t) => {
    let calls = 0
    const f = setup(t, async (_, p, out) => {
      if (++calls === 1) {
        edit(out)
        return
      }
      if (mode === 'decision') {
        out.finish('a', '请选择计费精度\n<egri-check>decision</egri-check>')
        return
      }
      out.step('find', { name: 'Bash', input: { command: 'ls build' }, status: 'failed', exitCode: 1 })
      const command =
        mode === 'wrapped'
          ? "/bin/zsh -lc 'npm test'"
          : mode === 'extra'
            ? "/bin/bash -lc 'npm test' || true"
            : 'npm test'
      out.step('test', {
        name: mode === 'execute' ? 'execute' : 'Bash',
        input: mode === 'background' ? { command, run_in_background: true } : { command },
        status: mode === 'failure' ? 'failed' : 'completed',
      })
      const receipt = {
        result: 'passed',
        tests:
          mode === 'duplicate'
            ? ['npm test', 'npm test']
            : [mode === 'mismatch' ? 'npm run other' : 'npm test'],
        diagnostics: ['ls build'],
      }
      out.finish('a', '已完成测试\n<egri-check>' + JSON.stringify(receipt) + '</egri-check>')
    })
    await until(() => !!(f.work()?.closed || f.work()?.blocker))
    assert.equal(calls, 2)
    assert.equal(!!f.work().closed, ['diagnostic', 'wrapped', 'execute'].includes(mode))
    if (mode === 'decision') {
      assert.equal(f.work().blocker, '请选择计费精度')
      assert.equal(f.work().blockerReason, 'decision')
      assert.equal((await f.feed())[0].target, f.work().target)
      const items = await f.notices()
      assert.equal(items[0].kind, 'attention')
      assert.equal(items[0].label, '需要你决定下一步')
      assert.equal(items[0].id, (await f.notices())[0].id)
      assert.equal(f.calls(), 1)
    }
    if (['duplicate', 'background', 'failure', 'mismatch'].includes(mode))
      assert.equal(f.work().blockerReason, 'evidence')
  })
}

test('原需求指定的验证在修改完成后实测通过，不再调模型重复跑一次', async (t) => {
  let calls = 0
  const f = setup(
    t,
    async (_, p, out) => {
      calls++
      out.step('e', { name: 'Edit', input: { file_path: 'shop.ts' }, status: 'completed' })
      check(out, true)
    },
    goal + '，最后执行 npm test 验证。',
  )
  await until(() => !!f.work()?.closed)
  assert.equal(calls, 1)
  assert.equal(f.work().stage, 'develop')
  assert.equal(f.work().verification, 'passed')
  assert.equal(f.work().previous?.length, 0)
  assert.equal((await f.feed())[0].response, '已修复，实测 18 元')
})
for (const mode of [
  'before',
  'parallel',
  'modified',
  'unstated',
  'incomplete',
  'background',
  'overlap',
  'failure',
  'extra',
  'child',
] as const) {
  test('验证证据不能直接复用 ' + mode + ' 时保留独立复验', async (t) => {
    let calls = 0
    const f = setup(
      t,
      async (_, p, out) => {
        calls++
        if (calls === 1) {
          if (mode === 'parallel') out.step('e', { name: 'Edit', status: 'running' })
          if (mode === 'parallel' || mode === 'before')
            out.step('s', {
              name: 'Bash',
              input: { command: 'npm test' },
              status: mode === 'before' ? 'completed' : 'running',
            })
          if (mode === 'overlap')
            out.step('prior', { name: 'Bash', input: { command: 'npm run generate' }, status: 'running' })
          out.step('e', { name: 'Edit', status: 'completed' })
          out.step('s', {
            name: 'Bash',
            input: { command: 'npm test', run_in_background: mode === 'background' },
            status: mode === 'failure' ? 'failed' : 'completed',
            child: mode === 'child',
          })
          if (mode === 'overlap') out.step('prior', { name: 'Bash', status: 'completed' })
          if (mode === 'modified') out.step('later', { name: 'Write', status: 'completed' })
          if (mode === 'extra')
            out.step('other', { name: 'Bash', input: { command: 'npm run generate' }, status: 'completed' })
          out.finish('one', '已执行\n<egri-check>{"result":"passed","tests":["npm test"]}</egri-check>')
        } else check(out, true)
      },
      goal +
        (mode === 'unstated' ? '' : mode === 'incomplete' ? '，执行 npm test --all' : '，执行 npm test'),
    )
    await until(() => !!f.work()?.closed)
    assert.equal(calls, 2)
    assert.equal(f.work().stage, 'verify')
    assert.equal((await f.feed())[0].response, '已修复，实测 18 元')
  })
}
