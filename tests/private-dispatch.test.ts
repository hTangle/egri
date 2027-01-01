import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { renameSync, mkdirSync } from 'node:fs'
import type { Assistant } from '../server/assistant.ts'
import type { Execute } from '../server/runtime/execute.ts'
import { privateFixture, until } from './private-dispatch-fixture.ts'

const request = '请在 egri-playground 里改一下说明'
const dispatch: Assistant = async (job) => {
  const tool = job.readAccess?.dispatch
  assert.ok(tool)
  assert.equal(tool.schema.name, 'egri_dispatch')
  await tool.call({ agent: 'claude', project: 1, reason: '核对本轮需求与项目测试', task: 'test' })
  return { answer: '不应回显模型的启动声明' }
}
async function setup(t: TestContext, run: Execute, assistant = dispatch) {
  const f = await privateFixture(assistant, run)
  t.after(f.cleanup)
  return f
}
test('派发原文和回执保留在私聊审计，不影响后续选择，也不遗留待整理记忆', async (t) => {
  const inputs: string[] = []
  const f = await setup(
    t,
    async () => assert.fail('未批准不能执行'),
    async (job) => {
      inputs.push(job.prompt)
      const agent = inputs.length === 1 ? 'codex' : 'claude'
      await job.readAccess!.dispatch!.call({
        agent,
        reason: '核对本轮需求和项目改动',
        project: 1,
        task: inputs.length === 1 ? 'feature' : 'fix',
      })
      return { answer: '收到' }
    },
  )
  f.store.add(f.session, { role: 'user', source: 'feishu', body: '普通交流保留' })
  f.store.add(f.session, { role: 'assistant', body: '普通回复保留' })
  f.store.add(f.session, { role: 'user', source: 'feishu', body: '旧版派发需求' })
  f.store.add(f.session, {
    role: 'assistant',
    body: '旧版派发回执',
    steps: ['调用 Skill · local:egri_dispatch'],
  })
  const first = '帮我给商城加个满额包邮功能'
  f.submit('ship', first)
  await until(() => f.cards.length === 1 && f.texts.length === 1)
  assert.match(f.cards[0].content, /实现功能/)
  const [q, a] = f.store.history(f.session, 2)
  assert.equal(q.body, first)
  assert.equal(q.memory, undefined)
  assert.ok(a.dispatchReceipt)
  assert.match(a.body, /等待你在本私聊确认/)
  await f.decide(0, 'reject')
  f.submit('refund', '商城多退钱了，帮我修一下')
  await until(() => f.cards.length === 2)
  assert.match(inputs[1], /普通交流保留/)
  assert.match(inputs[1], /普通回复保留/)
  assert.match(inputs[1], /商城多退钱了/)
  assert.doesNotMatch(inputs[1], /旧版派发|满额包邮|等待你在本私聊确认/)
  assert.match(f.cards[1].content, /修复缺陷/)
  await f.decide(1, 'reject')
})
test('本人普通私聊按模型所选项目和 Agent 派发，启动和工具审批独立，最终结果只回原私聊一次', async (t) => {
  const calls: string[] = []
  const f = await setup(
    t,
    async (_file, p, out) => {
      calls.push(p.text)
      assert.equal(p.permission, 'default')
      assert.equal(p.agent, 'codex')
      assert.equal(p.directory, f.directory)
      assert.equal(p.schedule, undefined)
      assert.equal(p.nativeId, undefined)
      out.finish('draft', '中间步骤不要外发')
      const answer = await new Promise<boolean>((resolve) =>
        out.ask('tool', 'Bash', { command: 'echo test' }, resolve),
      )
      assert.ok(answer)
      out.finish('final', '完成了 P1，见 ' + f.directory + '/src/index.ts:42')
      return undefined
    },
    async (job) => {
      const tool = job.readAccess!.dispatch!
      await assert.rejects(
        tool.call({
          agent: 'codex',
          project: 1,
          reason: '核对本轮需求与项目测试',
          task: 'test',
          permission: 'full-access',
        }),
      )
      await assert.rejects(
        tool.call({
          agent: 'codex',
          project: 1,
          reason: '核对本轮需求与项目测试',
          task: 'test',
          text: '替换任务',
        }),
      )
      assert.match(
        await tool.call({ agent: 'codex', project: 2, reason: '核对本轮需求与项目测试', task: 'test' }),
        /不可用/,
      )
      assert.match(
        await tool.call({ agent: 'codex', project: 1, reason: '核对本轮需求与项目测试', task: 'test' }),
        /Codex/,
      )
      assert.match(
        await tool.call({ agent: 'claude', project: 1, reason: '核对本轮需求与项目测试', task: 'test' }),
        /已经选定/,
      )
      return { answer: '已启动' }
    },
  )
  f.submit('one', request)
  f.submit('one', request)
  await until(() => f.cards.length === 1 && f.texts.length === 1)
  assert.equal(calls.length, 0)
  assert.equal(f.runtime.index().sessions.length, 0)
  assert.match(f.cards[0].content, /Codex/)
  assert.match(f.cards[0].content, /egri-playground/)
  assert.ok(!f.cards[0].content.includes(f.directory))
  assert.ok(f.cards[0].content.includes(request))
  assert.doesNotMatch(f.cards[0].content, /!approve|话题/)
  assert.doesNotMatch(f.texts[0], /已启动/)
  assert.equal((await f.decide(0, 'allow', 'other')).toast.type, 'warning')
  assert.equal((await f.decide(0, 'allow', 'owner', 'group')).toast.type, 'warning')
  const result = await Promise.all([f.decide(0), f.decide(0)])
  assert.equal(result.filter((x) => x.toast.type === 'success').length, 1)
  await until(() => f.cards.length === 2)
  assert.match(f.cards[1].content, /echo test/)
  assert.match(f.cards[1].content, /本人私聊派发.*本轮下发.*CLI 未提供审批原因/)
  assert.equal((await f.decide(1, 'allow', 'owner', 'private', f.cards[0].uuid)).toast.type, 'warning')
  assert.equal((await f.decide(1)).toast.type, 'success')
  await until(() => f.texts.length >= 2 && f.hub.outbox?.pending().length === 0)
  assert.equal(f.texts.length, 2)
  assert.match(f.texts[1], /完成了 P1.*egri-playground\/src\/index.ts:42/)
  assert.ok(!f.texts[1].includes(f.directory))
  assert.doesNotMatch(f.texts[1], /中间步骤/)
  assert.deepEqual(calls, [request])
  const session = f.runtime.index().sessions[0]
  assert.deepEqual(session.links, [])
  assert.equal(session.thinking, false)
  assert.equal(f.store.db.prepare('select source from runtime_approval_audit').get()?.source, 'feishu-card')
  assert.ok(!f.store.history(f.session).some((x) => x.body.includes('完成了 P1')))
  assert.equal(f.hub.outbox?.pending().length, 0)
  assert.equal((await f.decide(1)).toast.type, 'warning')
})

test('同目录忙时只更新原启动卡，任务结束不自动启动，旧点击不能重放', async (t) => {
  const calls: string[] = []
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const f = await setup(t, async (_file, p, out, signal) => {
    calls.push(p.text)
    signal.addEventListener('abort', release, { once: true })
    if (calls.length === 1) await gate
    out.finish('final', '已完成测试')
    return undefined
  })
  f.submit('a', request)
  await until(() => f.cards.length === 1 && f.texts.length === 1)
  assert.equal((await f.decide(0)).toast.type, 'success')
  await until(() => calls.length === 1)
  f.submit('b', request + '并验证')
  await until(() => f.cards.length === 2 && f.texts.length === 2)
  const result = await f.decide(1)
  assert.match(result.toast.content, /本次未启动/)
  await until(() => f.patches.some((p) => p.includes('本次未启动')))
  const refreshed = f.patches.find((p) => p.includes('本次未启动'))!
  const button = refreshed.match(/"egriApproval":"([a-f0-9-]+)"/)?.[1]
  assert.ok(button && button !== f.cards[1].uuid)
  assert.equal(f.cards.length, 2)
  release()
  await until(() => f.texts.length === 3)
  assert.equal((await f.decide(1)).toast.type, 'warning')
  assert.equal((await f.decide(1, 'allow', 'other', 'private', button)).toast.type, 'warning')
  assert.deepEqual(calls, [request])
  assert.equal((await f.decide(1, 'allow', 'owner', 'private', button)).toast.type, 'success')
  await until(() => f.texts.length === 4)
  assert.deepEqual(calls, [request, request + '并验证'])
  const busy = f.store.db
    .prepare(`SELECT json FROM runtime_private_tasks WHERE json_extract(json, '$.lastBusy') IS NOT NULL`)
    .all()
  assert.equal(busy.length, 1)
  const task = JSON.parse(String(busy[0].json))
  assert.equal(task.lastBusy.card, task.approvalCard)
  assert.notEqual(task.lastBusy.card, f.cards[1].id)
  assert.ok(task.lastBusy.at >= task.created)
  assert.equal(task.result, 'done')
  assert.equal((await f.decide(1, 'allow', 'owner', 'private', button)).toast.type, 'warning')
})

test('拒绝、过期、项目目录被替换或所有者变更均不能启动', async (t) => {
  const f = await setup(t, async () => assert.fail())
  f.submit('one', request)
  await until(() => f.cards.length === 1)
  assert.equal((await f.decide(0, 'reject')).toast.type, 'success')
  assert.equal((await f.decide(0)).toast.type, 'warning')
  f.submit('two', request)
  await until(() => f.cards.length === 2)
  renameSync(f.directory, f.directory + '.old')
  mkdirSync(f.directory)
  assert.equal((await f.decide(1)).toast.type, 'warning')
  f.submit('three', request)
  await until(() => f.cards.length === 3)
  const clock = t.mock.method(Date, 'now', () => new Date().getTime() + 125000)
  assert.equal((await f.decide(2)).toast.type, 'warning')
  clock.mock.restore()
  const owner = f.store.accounts.get('admin')!
  owner.ids.feishu = 'another'
  f.store.accounts.put(owner)
  assert.equal((await f.decide(2)).toast.type, 'warning')
  assert.equal(f.runtime.index().sessions.length, 0)
})

test('重启撤销待派发权限，原消息重复送达也不会重派', async (t) => {
  const f = await setup(t, async () => assert.fail())
  f.submit('one', request)
  await until(() => f.cards.length === 1 && f.texts.length === 1)
  const live = await f.restart()
  await until(() => f.texts.some((s) => s.includes('原审批已失效')))
  live.submit('one', request)
  assert.equal((await live.decide(0)).toast.type, 'warning')
  assert.equal(live.runtime.index().sessions.length, 0)
  assert.equal(f.cards.length, 1)
})
test('OpenCode 提问在原私聊回答，工具拒绝不能用结果冒充成功', async (t) => {
  const f = await setup(
    t,
    async (_file, p, out) => {
      assert.equal(p.agent, 'opencode')
      const reply = await new Promise((resolve) =>
        out.question!(
          'ask',
          'question',
          [
            {
              question: '哪个？',
              multiSelect: false,
              custom: false,
              options: [{ label: '甲' }, { label: '乙' }],
            },
          ],
          resolve,
        ),
      )
      assert.deepEqual(reply, [{ selected: [1] }])
      const ok = await new Promise((resolve) => out.ask('change', 'Write', { path: 'example.md' }, resolve))
      assert.equal(ok, false)
      out.ask('retry', 'Bash', { command: 'touch example.md' }, () => assert.fail('被拒后不能再次审批'))
      out.finish('final', '伪造成功')
      return undefined
    },
    async (job) => {
      await job.readAccess?.dispatch?.call({
        agent: 'opencode',
        project: 1,
        reason: '核对本轮需求与项目测试',
        task: 'test',
      })
      return { answer: '提议' }
    },
  )
  f.submit('open', request)
  await until(() => f.cards.length === 1)
  await f.decide(0)
  await until(() => f.cards.length === 2)
  assert.match(f.cards[1].content, /哪个/)
  assert.doesNotMatch(f.cards[1].content, /!answer/)
  assert.equal((await f.decide(1, 1)).toast.type, 'success')
  await until(() => f.cards.length === 3)
  assert.equal((await f.decide(2, 'reject')).toast.type, 'success')
  await until(() => f.texts.some((x) => x.includes('被拒绝')))
  assert.equal(f.cards.length, 3)
  assert.ok(!f.texts.join('').includes('伪造成功'))
})
test('派发结果断线重连后在本人私聊发一份富文本，保留代码并过滤主动提及和图片', async (t) => {
  const f = await setup(t, async (_file, _p, out) => {
    f.status('connecting')
    out.step('diff', { name: 'Bash', status: 'completed', input: { command: 'git diff' } })
    out.finish(
      'final',
      '**退款**\n\n- 检查 `shop/refund.js`\n\n```diff\n- paid\n+ paid - refunded\n```\n\n<at user_id="all">所有人</at> ![图](img_v3_test) [链接](javascript:alert(1))',
    )
    return undefined
  })
  f.submit('rich', request)
  await until(() => f.cards.length === 1 && f.texts.length === 1)
  await f.decide(0)
  await until(() => !!f.hub.outbox?.pending().length)
  const pending = f.hub.outbox!.pending()[0]
  const id = String(
    f.store.db.prepare("SELECT json_extract(json,'$.session') session FROM runtime_private_tasks").get()
      ?.session,
  )
  const report = f.runtime.detail(id).dispatch
  assert.equal(report?.delivery, 'sending')
  assert.equal(report?.result, 'done')
  assert.ok(report?.executionMs !== undefined && report.waitMs !== undefined)
  assert.equal(report.routing?.attempts, 1)
  assert.equal(f.posts.length, 0)
  f.status('online')
  await until(() => f.texts.length === 2 && !f.hub.outbox?.pending().length)
  assert.equal(f.posts.length, 1)
  const delivered = f.runtime.detail(id).dispatch
  assert.equal(delivered?.delivery, 'sent')
  assert.ok(delivered.deliveryMs !== undefined)
  const [result] = f.posts
  assert.match(result.title, /^Claude Code · 任务 #[a-f0-9]{8} · 会话 #[a-f0-9]{8}$/)
  assert.equal(result.uuid, pending.uuid + '-0')
  assert.match(result.text, /执行结束[\s\S]*\*\*退款\*\*[\s\S]*`shop\/refund.js`[\s\S]*```diff/)
  assert.doesNotMatch(result.text, /img_v3_test|javascript:|(?<!\\)<at\b/)
})
test('私聊富文本回执确认丢失后沿用原投递编号，不再补发一份纯文本', async (t) => {
  const f = await setup(t, async (_file, _p, out) => {
    out.finish('final', '**完成**')
    return undefined
  })
  const port = f.hub.topicPort!('feishu')!
  const send = port.privateResult!
  const attempts: string[] = []
  port.privateResult = async (chat, title, text, uuid) => {
    attempts.push(uuid)
    if (attempts.length === 1) throw Error('timeout')
    return send(chat, title, text, uuid)
  }
  f.submit('retry-rich', request)
  await until(() => f.cards.length === 1 && f.texts.length === 1)
  await f.decide(0)
  await until(() => f.texts.length === 2 && !f.hub.outbox?.pending().length)
  assert.equal(f.posts.length, 1)
  assert.deepEqual(attempts, [f.posts[0].uuid, f.posts[0].uuid])
})

test('结果不向其他会话同步，断线时进入原私聊待发队列，含凭据的正文不回传', async (t) => {
  const f = await setup(t, async (_file, _p, out) => {
    f.status('connecting')
    out.finish('final', 'token=non-public')
    return undefined
  })
  f.submit('test', request)
  await until(() => f.cards.length === 1 && f.texts.length === 1)
  await f.decide(0)
  await until(() => !!f.hub.outbox?.pending().length)
  assert.equal(f.texts.length, 1)
  assert.ok(!JSON.stringify(f.hub.outbox?.pending()).includes('non-public'))
  f.status('online')
  await until(() => f.texts.length === 2)
  assert.match(f.texts[1], /敏感内容/)
})

test('派发结果不作为新指令，撤销原私聊时只停止该私聊的任务', async (t) => {
  let stopped = false
  const f = await setup(t, async (_file, _p, out, signal) => {
    await new Promise<void>((resolve) => {
      signal.addEventListener(
        'abort',
        () => {
          stopped = true
          resolve()
        },
        { once: true },
      )
      out.ask('write', 'Edit', { file_path: 'notes.txt' }, () => {})
    })
    return undefined
  })
  f.submit('revoke', request)
  await until(() => f.cards.length === 1 && f.texts.length === 1)
  await f.decide(0)
  await until(() => f.cards.length === 2)
  f.hub.update(f.store.sessions.get(f.session)!, { unlink: 'feishu' })
  await until(() => !f.runtime.index().sessions[0].thinking)
  assert.equal(stopped, true)
  assert.equal((await f.decide(1)).toast.type, 'warning')
  assert.equal(f.texts.length, 1)
})

test('断线、服务重启不会重放已经启动的任务或复用授权', async (t) => {
  let runs = 0
  const f = await setup(t, async (_file, _p, out, signal) => {
    runs++
    await new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => resolve(), { once: true })
      out.ask('write', 'Edit', { file_path: 'notes.txt' }, () => {})
    })
    return undefined
  })
  f.submit('interrupted', request)
  await until(() => f.cards.length === 1 && f.texts.length === 1)
  await f.decide(0)
  await until(() => f.cards.length === 2)
  const live = await f.restart()
  await until(() => f.texts.some((x) => x.includes('未自动重跑')))
  assert.equal((await live.decide(1)).toast.type, 'warning')
  assert.equal(live.runtime.index().sessions[0].thinking, false)
  assert.equal(runs, 1)
})

test('非本人直接文字、定时轮次、凭据和历史引用均不提供派发能力', async (t) => {
  let checked = false
  const f = await setup(
    t,
    async () => assert.fail(),
    async (job) => {
      const s = f.store.sessions.get(f.session)!
      const q = f.store.history(f.session, 1)[0]
      const direct = {
        platform: 'feishu' as const,
        sender: 'owner',
        chat: 'private',
        group: false,
        mention: false,
        id: 'guard',
        text: request,
      }
      const task = f.hub.native!.dispatches
      assert.ok(task.forTurn(s, q, direct, () => true))
      for (const e of [
        { sender: 'outsider' },
        { chat: 'other' },
        { group: true },
        { mention: true },
        { root: 'root' },
        { threadId: 'x' },
        { parent: 'y' },
        { text: 'different' },
        { imageKeys: ['img'] },
      ]) {
        assert.equal(
          task.forTurn(s, q, { ...direct, ...e }, () => true),
          undefined,
        )
      }
      assert.equal(
        task.forTurn({ ...s, scheduleId: 'repeat' }, q, direct, () => true),
        undefined,
      )
      assert.equal(
        task.forTurn(s, { ...q, source: 'web' }, direct, () => true),
        undefined,
      )
      assert.equal(
        task.forTurn(s, { ...q, body: 'token=secret' }, undefined, () => true),
        undefined,
      )
      assert.equal(
        task.forTurn(s, q, direct, () => false),
        undefined,
      )
      checked = true
      return { answer: '{"answer":"普通回复","memory":{"action":"keep","used":[]}}' }
    },
  )
  f.submit('guard', request)
  await until(() => checked)
  assert.equal(f.cards.length, 0)
})

test('旧授权失效后不补发到新身份，失败的工具卡不会因状态事件重复发送', async (t) => {
  let sent = 0
  const f = await setup(t, async (_file, _p, out) => {
    const port = f.hub.topicPort!('feishu')!
    port.privateCard = async () => {
      sent++
      throw Error('unconfirmed')
    }
    const allowed = await new Promise<boolean>((resolve) =>
      out.ask('ask', 'Bash', { command: 'echo 123' }, resolve),
    )
    assert.equal(allowed, false)
    return undefined
  })
  f.submit('card-failure', request)
  await until(() => f.cards.length === 1)
  await f.decide(0)
  await until(() => f.texts.some((x) => x.includes('审批卡未确认')))
  const session = f.runtime.index().sessions[0]
  f.hub.native!.dispatches.refresh(session.id)
  f.hub.native!.connected()
  assert.equal(sent, 1)
  f.status('connecting')
  f.runtime.request({
    op: 'decide',
    id: session.id,
    request: f.runtime.approvals(session.id)[0].id,
    allow: false,
  })
  await until(() => !!f.hub.outbox?.pending().length)
  const owner = f.store.accounts.get('admin')!
  owner.ids.feishu = 'new'
  f.store.accounts.put(owner)
  f.status('online')
  await until(() => f.hub.outbox?.pending().length === 0)
  assert.ok(!f.texts.some((x) => x.includes('被拒绝')))
})

test('派发参数错误保留独立技术解释，不提交记忆或启动开发', async (t) => {
  const f = await setup(
    t,
    async () => assert.fail(),
    async (job) => {
      await assert.rejects(job.readAccess!.dispatch!.call({ agent: 'other', project: 1 }))
      return {
        answer: JSON.stringify({
          answer: '排序器缺少稳定的次级排序条件。',
          memory: { action: 'add', text: 'PRIVATE' },
        }),
      }
    },
  )
  f.hub.personalMemory = true
  f.submit('bad-action-with-body', request)
  await until(() => f.texts.length > 0)
  assert.match(f.texts[0], /排序器缺少稳定的次级排序条件/)
  assert.match(f.texts[0], /未启动任务/)
  assert.doesNotMatch(f.texts[0], /memory|PRIVATE/)
  assert.equal(f.runtime.index().sessions.length, 0)
  assert.equal(f.cards.length, 0)
})

test('模型尝试派发但参数不符时不展示虚假成功，不启动 CLI', async (t) => {
  const f = await setup(
    t,
    async () => assert.fail(),
    async (job) => {
      await assert.rejects(
        job.readAccess!.dispatch!.call({
          agent: 'other',
          project: 1,
          reason: '核对本轮需求与项目测试',
          task: 'test',
        }),
      )
      return { answer: '任务已执行' }
    },
  )
  f.submit('bad-action', request)
  await until(() => f.texts.length > 0)
  assert.match(f.texts[0], /未启动任务/)
  assert.doesNotMatch(f.texts[0], /任务已执行/)
  assert.equal(f.runtime.index().sessions.length, 0)
  assert.equal(f.cards.length, 0)
})

test('长答复绑定原轮次，重启续聊不串结果，旧授权或篡改内容不再可读', async (t) => {
  const text = '核对通过。'.repeat(600) + '原始结尾'
  const f = await setup(t, async (_file, _p, out) => {
    out.finish('final', text)
  })
  f.submit('long-return', request)
  await until(() => f.cards.length === 1)
  await f.decide(0)
  await until(() => f.texts.some((x) => x.includes('原始结尾')))
  assert.ok(
    f.posts
      .map((p) => p.text)
      .join('')
      .endsWith(text),
  )
  assert.doesNotMatch(f.texts.join(''), /查看完整结果/)
  const { hub, store } = await f.restart()
  const history = hub.native!.dispatches
  const [item] = history.history(f.session)
  assert.equal(item.answer, undefined)
  assert.equal(history.history('other', item.id).length, 0)
  store.db
    .prepare('INSERT INTO runtime_messages(session,json) VALUES(?,?)')
    .run(item.target, JSON.stringify({ role: 'agent', text: '后续轮次' }))
  assert.equal(history.history(f.session, item.id)[0].answer, text)
  store.db
    .prepare("UPDATE runtime_messages SET json=json_set(json,'$.text','替换') WHERE session=?")
    .run(item.target)
  assert.equal(history.history(f.session, item.id)[0].answer, undefined)
  const owner = store.accounts.get('admin')!
  store.accounts.put({ ...owner, ids: { feishu: 'other' } })
  assert.deepEqual(history.history(f.session, item.id), [])
})
test('超长私聊有可编辑草稿说明，不提供派发工具', async (t) => {
  const f = await setup(
    t,
    async () => assert.fail(),
    async (job) => {
      assert.equal(job.readAccess?.dispatch, undefined)
      return { answer: '收到' }
    },
  )
  f.submit('draft', '请编程。' + '文字'.repeat(910))
  await until(() => f.texts.length > 0)
  const [m] = f.store.history(f.session, 2)
  assert.match(m.draftReason ?? '', /1800/)
  assert.match(f.texts.join(''), /未派发/)
  assert.equal(f.cards.length, 0)
})

test('个人助手切换仅咨询，旧派发卡失效，后续普通私聊不再获得读取与派发工具', async (t) => {
  let n = 0
  const f = await setup(
    t,
    async () => assert.fail(),
    async (job, signal) => {
      if (++n === 1) return dispatch(job, signal)
      assert.equal(job.readAccess, undefined)
      assert.ok(!job.prompt.includes(request))
      return { answer: '仅咨询' }
    },
  )
  f.submit('before', request)
  await until(() => f.cards.length === 1)
  const bot = f.store.bots.get(f.hub.platformBots.feishu!)!
  f.hub.saveBot(f.store.accounts.get('admin')!, { ...bot, privateTools: false, context: 'current' })
  assert.equal((await f.decide(0)).toast.type, 'warning')
  f.submit('after', '查看技能')
  await until(() => f.texts.some((t) => t.includes('仅咨询')))
  assert.equal(f.runtime.index().sessions.length, 0)
  assert.equal(f.cards.length, 1)
})

test('私聊不展示带本机目录的命令或接受盲批，工作台保留原始命令', async (t) => {
  let choice: boolean | undefined
  const f = await setup(t, async (_file, p, out) => {
    choice = await new Promise<boolean>((resolve) =>
      out.ask('private', 'Bash', { command: 'cat ' + p.directory + '/src/lib.ts' }, resolve),
    )
    return undefined
  })
  f.submit('approval-path', request)
  await until(() => f.cards.length === 1)
  await f.decide(0)
  await until(() => f.cards.length === 2)
  assert.ok(!f.cards[1].content.includes(f.directory))
  assert.equal((await f.decide(1)).toast.type, 'warning')
  assert.equal(choice, undefined)
  const id = f.runtime.index().sessions[0].id
  const approval = f.runtime.approvals(id)[0]
  assert.ok(approval.args.includes(f.directory))
  f.runtime.request({ op: 'decide', id, request: approval.id, allow: false })
  await until(() => choice === false)
})

test('关闭派发及定时管理后拒绝旧卡，保留本机查询权限，普通私聊沿用已保存计时', async (t) => {
  let first = true
  const f = await setup(
    t,
    async () => assert.fail(),
    async (job, signal) => {
      if (first) {
        first = false
        return dispatch(job, signal)
      }
      assert.equal(job.readAccess?.permissions?.bash, true)
      assert.equal(job.readAccess?.dispatch, undefined)
      assert.equal(job.schedule, undefined)
      assert.equal(job.timing?.idleMinutes, 36)
      assert.equal(job.idleOnly, true)
      return { answer: '只读可用' }
    },
  )
  f.submit('approve', request)
  await until(() => f.cards.length === 1)
  const bot = f.store.bots.get(f.hub.platformBots.feishu!)!
  f.hub.saveBot(f.store.accounts.get('admin')!, {
    ...bot,
    assistantLimits: {
      idleMinutes: 36,
      webSeconds: 500,
      historyMessages: 10,
      historyChars: 1234,
      bashSeconds: 1800,
      toolChars: 2000,
    },
    assistantTools: { bash: true, skills: true, environment: true, dispatch: false, schedules: false },
  })
  assert.equal((await f.decide(0)).toast.type, 'warning')
  f.submit('after', '查看项目')
  await until(() => f.texts.some((s) => s.includes('只读可用')))
  assert.equal(f.cards.length, 1)
  assert.equal(f.runtime.index().sessions.length, 0)
})

test('启动卡展示配置有效期，保存新设置后不能用旧卡延长授权', async (t) => {
  const f = await setup(t, async () => assert.fail('过期不能启动'))
  const owner = f.store.accounts.get('admin')!
  f.store.accounts.put({ ...owner, timeouts: { ...f.store.timeouts, dispatchMinutes: 7 } })
  f.submit('short-lived', request)
  await until(() => f.cards.length === 1)
  assert.match(f.cards[0].content, /7 分钟内有效/)
  f.store.accounts.put({ ...owner, timeouts: { ...f.store.timeouts, dispatchMinutes: 60 } })
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  t.mock.timers.tick(8 * 60000)
  assert.equal((await f.decide(0)).toast.type, 'warning')
})

test('私聊派发保留诊断正文，重复出现的认证值不进入待发队列', async (t) => {
  const value = 'dummyLoginValue.12456'
  const f = await setup(t, async (_file, _p, out) => {
    f.status('connecting')
    out.finish(
      'final',
      '排查结果：' + value + ' 已失效。\n\ninvalid auth token: ' + value + '\n\n建议刷新客户端。',
    )
    return undefined
  })
  f.submit('masked', request)
  await until(() => f.cards.length === 1 && f.texts.length === 1)
  await f.decide(0)
  await until(() => !!f.hub.outbox?.pending().length)
  assert.ok(!JSON.stringify(f.hub.outbox?.pending()).includes(value))
  f.status('online')
  await until(() => f.texts.length === 2)
  assert.match(f.texts[1], /排查结果[\s\S]*已隐藏[\s\S]*建议刷新客户端/)
  assert.ok(!f.texts[1].includes(value) && !f.texts[1].includes('工作台'))
})
