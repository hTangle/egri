import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { topicFixture } from './topic-fixture.ts'
import { acpQuestion } from '../server/runtime/acp-questions.ts'
import { claudeQuestion, codexQuestion } from '../server/runtime/questions.ts'
import type { Channel, NativeAgent } from '../server/runtime/protocol.ts'

const options = [{ label: '方案甲', description: '保守变更' }, { label: '方案乙' }]
async function setup(t: TestContext, agent: NativeAgent = 'claude') {
  const results: unknown[] = []
  const prompts: string[] = []
  const f = await topicFixture(async (_, p, out, signal) => {
    prompts.push(p.text)
    await new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => resolve(), { once: true })
      const done = (value: unknown) => {
        results.push(value)
        out.finish('msg', '继续原任务')
        resolve()
      }
      const channel: Channel = { ...out, write() {}, done() {} }
      const question = p.text === '敏感' ? '是否读取 .env 文件？' : '选哪个方案？'
      if (agent === 'claude')
        claudeQuestion(channel, 'key', { questions: [{ question, options }] }, 'call', done)
      if (agent === 'codex')
        codexQuestion(
          channel,
          'key',
          {
            itemId: 'call',
            questions: [
              { id: 'a', question, options },
              { id: 'b', question: '版本名是什么？' },
            ],
          },
          done,
        )
      if (agent === 'opencode')
        acpQuestion(
          channel,
          'key',
          {
            mode: 'form',
            message: '选择功能',
            requestedSchema: {
              type: 'object',
              properties: {
                sections: {
                  type: 'array',
                  title: '要哪些章节？',
                  minItems: 2,
                  maxItems: 2,
                  items: {
                    anyOf: [
                      { const: 'intro', title: '简介' },
                      { const: 'usage', title: '用法' },
                      { const: 'design', title: '设计' },
                    ],
                  },
                },
                note: { type: 'string', title: '还要补充什么？' },
              },
            },
          },
          done,
        )
    })
    return undefined
  }, agent)
  t.after(async () => {
    for (const s of f.runtime.index().sessions)
      if (s.thinking) f.runtime.request({ op: 'action', id: s.id, action: 'abort' })
    await tick()
    await f.close()
  })
  const start = async (text = '开始') => {
    const id = f.create()
    assert.equal((await f.request(f.enable(id))).statusCode, 200)
    await f.send(id, text)
    return { id, request: f.runtime.approvals(id)[0].id, root: f.roots.at(-1)!.id }
  }
  return { ...f, start, results, prompts }
}

function controls(content: string) {
  const { body, config, header } = JSON.parse(content)
  assert.equal(config.enable_forward, false)
  assert.equal(header.title.content, '等待回答')
  const form = body.elements.find((item: { tag: string }) => item.tag === 'form')
  const buttons = body.elements.filter((item: { tag: string }) => item.tag === 'button')
  const fields = form.elements.filter((item: { tag: string }) => item.tag !== 'div')
  return { button: (i: number) => buttons.at(i).behaviors[0].value, fields, submit: fields.at(-1).name }
}

test('Claude 问题只由本人在原话题消费一次，按钮不能冒充审批，原轮继续', async (t) => {
  const f = await setup(t)
  const a = await f.start(),
    b = await f.start()
  const [card, other] = f.cards
  const { button } = controls(card.content)
  assert.match(card.content, /保守变更/)
  assert.doesNotMatch(card.content, /!approve|!reject/)
  assert.ok(card.thread && card.root === a.root)
  const choice = button(1)
  for (const attempt of [
    f.click(card.id, choice, 'other'),
    f.click(card.id, choice, 'ou_owner', 'wrong'),
    f.click(other.id, choice),
    f.click(card.id, { ...choice, choice: 5 }),
    f.click(card.id, { egriApproval: a.request, decision: 'reject' }),
  ])
    assert.equal((await attempt).toast.type, 'warning')
  await f.receive(a.root, '!approve ' + a.request)
  await f.receive(a.root, '!reject ' + a.request)
  await f.receive(b.root, '!answer ' + a.request + ' 2')
  await f.receive(a.root, '!status')
  assert.match(f.replies.at(-1)!.text, /待回答[\s\S]*!answer/)
  assert.deepEqual(f.results, [])
  const decisions = await Promise.all([
    f.click(card.id, choice, undefined, undefined, { form_value: {} }),
    f.click(card.id, button(-1)),
  ])
  assert.deepEqual(
    decisions.map((d) => d.toast.type),
    ['success', 'warning'],
  )
  await tick()
  assert.deepEqual(f.results, [{ '选哪个方案？': '方案乙' }])
  assert.equal(f.runtime.approvals(b.id).length, 1)
  assert.match(f.patches[0].content, /已回答/)
  assert.doesNotMatch(f.patches[0].content, /方案乙|button|!answer/)
  assert.equal(f.runtime.detail(a.id).queue, undefined)
  assert.equal(f.prompts.length, 2)
  assert.equal(
    (await f.request({ op: 'answer', id: a.id, request: a.request, answers: null })).statusCode,
    409,
  )
  assert.deepEqual(f.main, [])
})

test('OpenCode 多选表单校验重复、最少数量、敏感输入和错卡，按原始值回复', async (t) => {
  const f = await setup(t, 'opencode')
  await f.start()
  const card = f.cards[0]
  const { fields, submit } = controls(card.content)
  const [pick, input] = fields
  assert.equal(pick.tag, 'multi_select_static')
  assert.equal(input.tag, 'input')
  const send = (answers: string[], text = '摘要', name = submit) =>
    f.click(card.id, undefined, undefined, undefined, {
      name,
      form_value: { [pick.name]: answers, [input.name]: text },
    })
  for (const res of [
    send(['1']),
    send(['2', '2']),
    send(['1', '3'], 'password=test'),
    send(['1', '2'], 'text', 'wrong'),
  ])
    assert.equal((await res).toast.type, 'warning')
  assert.deepEqual(f.results, [])
  assert.equal((await send(['3', '1'])).toast.type, 'success')
  assert.deepEqual(f.results, [
    {
      action: 'accept',
      content: Object.assign(Object.create(null), { sections: ['design', 'intro'], note: '摘要' }),
    },
  ])
  assert.doesNotMatch(JSON.stringify(f.patches), /摘要/)
})

test('Codex 多题表单提供单选与自由输入，网页先答、跳过和关闭同步会撤销旧卡', async (t) => {
  const f = await setup(t, 'codex')
  const a = await f.start()
  const card = f.cards[0]
  const { fields, submit, button } = controls(card.content)
  assert.equal(fields[0].tag, 'select_static')
  const form = { name: submit, form_value: { [fields[0].name]: '2', [fields[1].name]: '春天' } }
  assert.equal((await f.click(card.id, {}, undefined, undefined, form)).toast.type, 'success')
  assert.deepEqual(f.results, [{ answers: { a: { answers: ['方案乙'] }, b: { answers: ['春天'] } } }])
  const b = await f.start()
  assert.equal((await f.click(f.cards[1].id, undefined, undefined, undefined, form)).toast.type, 'warning')
  assert.equal(
    (await f.request({ op: 'answer', id: b.id, request: b.request, answers: null })).statusCode,
    200,
  )
  assert.match(f.patches.at(-1)!.content, /已跳过/)
  const c = await f.start()
  await f.request({ op: 'unlink', id: c.id, platform: 'feishu' })
  assert.match(f.patches.at(-1)!.content, /提问已失效/)
  await f.request(f.enable(c.id))
  await f.receive(c.root, '!skip ' + c.request)
  assert.equal(
    (await f.click(f.cards[2].id, controls(f.cards[2].content).button(-1))).toast.type,
    'warning',
  )
  assert.equal((await f.click(card.id, button(-1))).toast.type, 'warning')
  assert.equal(f.runtime.approvals(c.id).length, 1)
  assert.equal(f.runtime.approvals(a.id).length, 0)
  assert.equal(f.results.length, 2)
})

test('问题卡投递被明确拒绝后只在原话题提供文字回答，不进入私聊或群聊模型', async (t) => {
  const f = await setup(t, 'codex')
  f.flags.rejectCard = true
  const { request, root, id } = await f.start()
  assert.deepEqual(f.cards, [])
  const fallback = f.replies.at(-1)!
  assert.ok(fallback.thread && fallback.root === root)
  assert.match(fallback.text, /方案甲[\s\S]*版本名[\s\S]*!answer /)
  const cmd = '!answer ' + request + ' 2\n=春天 2026'
  await f.receive(root, cmd, { group: true, mention: true })
  await f.receive(root, cmd, { root: undefined, threadId: undefined, parent: undefined })
  await f.receive(root, cmd, { sender: 'someone-else' })
  await f.receive(root, '!answer ' + request + ' 1')
  await f.receive(root, '!answer ' + request + ' 1\n=token=secret')
  assert.deepEqual(f.main, [])
  assert.deepEqual(f.results, [])
  await f.receive(root, cmd)
  await f.receive(root, cmd)
  assert.deepEqual(f.results, [{ answers: { a: { answers: ['方案乙'] }, b: { answers: ['春天 2026'] } } }])
  assert.equal(f.prompts.length, 1)
  assert.equal(f.runtime.approvals(id).length, 0)
  assert.doesNotMatch(JSON.stringify(f.replies), /春天|secret/)
})

test('隐藏敏感问题，Full Access 需话题授权并在提交时复查', async (t) => {
  const f = await setup(t)
  const { id, root, request } = await f.start('敏感')
  await f.receive(root, '!skip ' + request)
  await f.receive(root, '!status')
  assert.doesNotMatch(JSON.stringify(f.replies), /\.env/)
  assert.equal(f.runtime.approvals(id).length, 1)
  await f.request({ op: 'answer', id, request, answers: null })
  await tick()
  f.runtime.request({
    op: 'change',
    id,
    field: 'permission',
    value: 'full-access',
    confirmFullAccess: true,
  })
  const webSend = async (text: string) => {
    await f.runtime.request({ op: 'send', id, text, fullAccess: true })
    await tick()
  }
  await webSend('高权限')
  assert.equal(f.cards.length, 0)
  assert.match(f.replies.at(-1)!.text, /Full Access/)
  const next = f.runtime.approvals(id)[0].id
  await f.receive(root, '!answer ' + next + ' 1')
  assert.equal(f.runtime.approvals(id).length, 1)
  await f.request({ op: 'answer', id, request: next, answers: null })
  await tick()
  const access = (full: boolean) =>
    f.request({
      op: 'feishuAccess',
      id,
      full,
      revision: f.runtime.detail(id).session.feishuAccess!.revision,
      ...(full ? { confirmFullAccess: true } : {}),
    })
  assert.equal((await access(true)).statusCode, 200)
  await webSend('已授权')
  const card = f.cards[0]
  assert.equal((await access(false)).statusCode, 200)
  assert.equal((await f.click(card.id, controls(card.content).button(0))).toast.type, 'warning')
  assert.match(f.patches.at(-1)!.content, /提问已失效/)
  assert.equal(f.runtime.approvals(id).length, 1)
})

test('可以自填单选答案或跳过，未指定问题的普通留言仍然排队', async (t) => {
  const f = await setup(t)
  await f.start()
  const card = f.cards[0]
  const { fields, submit } = controls(card.content)
  const form = { name: submit, form_value: { [fields[0].name]: '采用第三种方案' } }
  assert.equal((await f.click(card.id, undefined, undefined, undefined, form)).toast.type, 'success')
  assert.deepEqual(f.results, [{ '选哪个方案？': '采用第三种方案' }])
  const b = await f.start()
  assert.equal(
    (await f.click(f.cards[1].id, controls(f.cards[1].content).button(-1))).toast.type,
    'success',
  )
  assert.equal(f.runtime.approvals(b.id).length, 0)
  const c = await f.start()
  await f.receive(c.root, '!skip ' + c.request)
  assert.equal(f.runtime.approvals(c.id).length, 0)
  assert.deepEqual(f.results.slice(1), [undefined, undefined])
  const d = await f.start()
  await f.receive(d.root, '稍后再看另一项')
  assert.equal(f.runtime.detail(d.id).queue?.items.length, 1)
  assert.equal(f.runtime.approvals(d.id).length, 1)
  assert.equal(f.results.length, 3)
})
