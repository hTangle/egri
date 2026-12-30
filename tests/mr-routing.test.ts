import './fixtures/test-plugins.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readDiff } from '../server/code/merge-request.ts'
import { routingMaterial } from '../server/code/mr-routing.ts'
import { checkReport, privateFixture, until } from './private-dispatch-fixture.ts'

const mr = { repo: 'demo/shop', number: 7 }
const base = 'a'.repeat(40),
  head = 'b'.repeat(40)
const url = 'https://git.example.invalid/demo/shop/merge_requests/7'
const title = '退款校验与金额字段变更'
const raw = {
  repository: { path: mr.repo },
  merge_request: { Number: 7, Title: title, ChangesCount: 2, Description: 'not-for-dispatch' },
  range: { from: base, to: head },
  version: { Number: 2, BaseCommitId: base, SourceCommitId: head },
  summary: { insertions: 0, deletions: 0 },
  files: [
    {
      Path: 'src/cart.ts',
      FromCommit: base,
      ToCommit: head,
      ChangeType: 'modified',
      LinesInserted: null,
      LinesDeleted: null,
      RawPatch:
        '@@ -1,2 +1,3 @@\n context\n-before\n+privatePatchBody\n+extra\n@@ -12 +13 @@\n-old\n\\ No newline at end of file\n+after\n',
    },
    {
      Path: 'types/price.ts',
      FromPath: 'old/price.ts',
      ChangeType: 'renamed',
      RawPatch: '@@ -0,0 +1 @@\n+second\n',
    },
  ],
}

test('派发摘要以同一版差异为准，核对增删和改名，不复制补丁、作者资料或描述', () => {
  const { pin, summary } = routingMaterial(mr, raw)
  assert.deepEqual(pin, { ...mr, version: 2, title, base, head })
  assert.deepEqual(summary, {
    mr: 'demo/shop!7 · v2 · aaaaaaaaaaaa…bbbbbbbbbbbb',
    title,
    totalFiles: 2,
    countedFiles: 2,
    added: 4,
    removed: 2,
    omittedFiles: 0,
    files: [
      { path: 'src/cart.ts', from: undefined, change: 'modified', added: 3, removed: 2, hunks: 2 },
      { path: 'types/price.ts', from: 'old/price.ts', change: 'renamed', added: 1, removed: 0, hunks: 1 },
    ],
  })
  assert.throws(() => routingMaterial(mr, { ...raw, range: { from: base, to: base } }), /版本不匹配/)
})

test('不可信路径、敏感标题和错误版本被排除，截断、二进制或缺少统计不能当作零改动', () => {
  const { summary } = routingMaterial(mr, {
    ...raw,
    merge_request: { Number: 7, Title: 'token=do-not-send' },
    files: [
      { Path: 'sub/.env' },
      { Path: 'src/name.ts', FromPath: '.ssh/id_rsa' },
      { Path: 'src/name.ts', ToPath: 'etc/key.pem' },
      { Path: 'evil\nfile.ts' },
      { Path: '../private.txt' },
      { Path: 'outdated.ts', ToCommit: base },
      { Path: 'binary.png', IsBinary: true, LinesInserted: 100, LinesDeleted: 2 },
      { Path: 'incomplete.ts', RawPatch: '@@ -1,2 +1,3 @@\n-a\n+b\n' },
      { Path: 'truncated.ts', RawPatch: raw.files[0].RawPatch, Truncated: true },
      { Path: 'large.ts', TooLarge: true, LinesInserted: 0, LinesDeleted: 0 },
    ],
  })
  assert.equal(summary.title, undefined)
  assert.equal(summary.omittedFiles, 6)
  assert.equal(summary.countedFiles, 0)
  assert.equal(summary.added, undefined)
  assert.equal(summary.removed, undefined)
  assert.deepEqual(
    summary.files.map((f) => f.path),
    ['binary.png', 'incomplete.ts', 'truncated.ts', 'large.ts'],
  )
  const noFiles = routingMaterial(mr, { ...raw, files: undefined }).summary
  assert.equal(noFiles.omittedFiles, 2)
  assert.equal(noFiles.countedFiles, 0)
})

test('大型变更先展示不同目录，清单有界但合计统计覆盖所有可核实文件', () => {
  const files = Array.from({ length: 250 }, (_, i) => ({
    Path: 'generated/file' + i + '.ts',
    LinesInserted: 100,
    LinesDeleted: 1,
  }))
  files.push({ Path: 'src/core.ts', LinesInserted: 1, LinesDeleted: 1 })
  const { summary } = routingMaterial(mr, { ...raw, files })
  assert.ok(JSON.stringify(summary.files).length <= 2050)
  assert.equal(summary.files[1].path, 'src/core.ts')
  assert.equal(summary.totalFiles, 251)
  assert.equal(summary.added, 25001)
  assert.equal(summary.countedFiles, 251)
  assert.equal(summary.omittedFiles, 251 - summary.files.length)
})

for (const split of [false, true])
  test('同一条裸链接只请求一次派发，由助手选择' + (split ? '并行和依赖复核' : '单人评审'), async (t) => {
    let reads = 0,
      selections = 0,
      workers = 0
    const f = await privateFixture(
      async (job) => {
        selections++
        assert.equal(
          job.prompt,
          JSON.stringify({ question: url, changes: [routingMaterial(mr, raw).summary] }),
        )
        assert.doesNotMatch(job.system!, /退款校验|cart\.ts/)
        assert.doesNotMatch(job.prompt, /privatePatchBody|not-for-dispatch|RawPatch/)
        assert.equal(job.readAccess!.question, url)
        assert.equal(job.readAccess!.dispatchOnly, true)
        const decision = { agent: 'claude', task: 'review', project: 1, reason: '核对金额边界与调用方' }
        await job.readAccess!.dispatch!.call(
          split
            ? {
                ...decision,
                parallel: {
                  focus: '金额校验',
                  others: [
                    { agent: 'codex', focus: '类型变化' },
                    { agent: 'opencode', focus: '交叉核实', after: ['claude', 'codex'] },
                  ],
                },
              }
            : decision,
        )
        return { answer: '已选定' }
      },
      async (_, p, out) => {
        workers++
        assert.equal(p.text, url)
        assert.equal(p.permission, 'read-only')
        assert.deepEqual(p.reviewMrs, [{ ...mr, base, head, title, version: 2 }])
        if (p.agent === 'opencode') assert.match(p.reviewWork!.context!, /核对完成/)
        out.finish('final', '核对完成')
      },
    )
    t.after(f.cleanup)
    f.hub.readMergeRequest = async (target, _, summaryOnly) => {
      reads++
      assert.deepEqual(target, mr)
      assert.equal(summaryOnly, true)
      return raw
    }
    f.submit('direct', url)
    await until(() => f.cards.length === 1)
    assert.equal(f.cards[0].content.includes('后复核'), split)
    assert.equal(workers, 0)
    assert.equal((await f.decide(0)).toast.type, 'success')
    await until(() => f.texts.length === 2)
    assert.match(f.texts.at(-1)!, /核对完成/)
    assert.equal(workers, split ? 3 : 1)
    assert.equal(reads, 1)
    assert.equal(selections, 1)
    assert.doesNotMatch(
      JSON.stringify(f.store.db.prepare('SELECT json FROM runtime_private_tasks').all()),
      /privatePatchBody|cart\.ts|not-for-dispatch/,
    )
  })

test('插件只接收有效仓库与本轮读权限，错误不回传内部细节', async () => {
  const ctrl = new AbortController()
  assert.deepEqual(await readDiff(mr, ctrl.signal, true), { files: [] })
  await assert.rejects(readDiff({ ...mr, number: 8 }, ctrl.signal, true), { message: '无法读取 MR' })
  await assert.rejects(readDiff({ ...mr, repo: '../secret' }, ctrl.signal), /无效 MR/)
  ctrl.abort()
  await assert.rejects(readDiff(mr, ctrl.signal), { name: 'AbortError' })
})

for (const mode of [
  'none',
  'group',
  'mutual',
  'scope',
  'corrupt',
  'failed',
  'cancel',
  'long',
  'restart',
] as const)
  test('根据核查结果提出 MR 复核，全组只汇总一次 · ' + mode, async (t) => {
    const { decisionPrompt, parseDecision } = await import('../server/runtime/cross-review.ts')
    const choice = decisionPrompt(['codex'])!
    assert.equal(parseDecision('分析\n' + choice.tag + 'claude｜不能自审', choice), undefined)
    assert.equal(parseDecision('分析\n' + choice.tag + 'codex｜token=bad', choice), undefined)
    assert.equal(
      parseDecision('分析\n' + choice.tag + 'codex｜两次\n' + choice.tag + '无需', choice),
      undefined,
    )
    assert.equal(parseDecision('分析\n【复核-1234】codex｜非本轮', choice), undefined)
    let calls = 0
    const initial: string[] = [],
      later: string[] = []
    const contexts: string[] = []
    const errors: unknown[] = []
    let release!: () => void
    const waiting = new Promise<void>((r) => (release = r))
    const f = await privateFixture(
      async (job) => {
        calls++
        await job.readAccess!.dispatch!.call({
          project: 1,
          agent: 'claude',
          task: 'review',
          reason: '核查退款边界和金额类型',
          parallel: {
            focus: '金额校验',
            others: [
              { agent: 'codex', focus: '账单查询' },
              { agent: 'opencode', focus: '类型变化' },
            ],
          },
        })
        return { answer: '确认分工' }
      },
      async (_, p, out, signal) => {
        try {
          assert.equal(p.text, url)
          assert.equal(p.permission, 'read-only')
          assert.equal(p.nativeId, undefined)
          assert.ok(p.reviewWork?.bundle)
          const body = mode === 'long' ? '结'.repeat(140) + '\n' + '依据'.repeat(211) : ''
          const w = p.reviewWork
          assert.equal(p.reviewMrs?.[0].head, head)
          w.snapshot!(head)
          if (w.context) {
            assert.equal(w.decisionInstruction, undefined)
            assert.equal(initial.length, 3)
            later.push(p.agent)
            contexts.push(w.context)
            assert.doesNotMatch(w.context, /【复核-/)
            if (mode === 'failed') return '模拟复核失败'
            out.finish(
              'final',
              '【未见风险】退款｜复核已找到反例' + p.agent + body + '\n【复核-0123456789】codex｜不得递归',
            )
          } else {
            assert.deepEqual(
              w.peers?.slice().sort(),
              ['金额校验', '账单查询', '类型变化'].filter((v) => v !== w.focus).sort(),
            )
            initial.push(p.agent)
            const tag = w.decisionInstruction?.match(/【复核-[a-f0-9]{10}】/)?.[0]
            assert.ok(tag)
            if (p.agent === 'opencode') {
              await waiting
              if (signal.aborted) return '中断'
            }
            const request =
              mode === 'none' || (mode === 'cancel' && p.agent === 'claude')
                ? '无需'
                : p.agent === 'codex'
                  ? mode === 'mutual' || mode === 'long'
                    ? 'claude｜核实返回值'
                    : '无需'
                  : 'codex｜请核对' + p.agent + '的调用方'
            out.finish('final', '【有风险】退款｜初审' + p.agent + body + '\n' + tag + request)
          }
          await w.inspect!(f.directory)
        } catch (e) {
          errors.push(e)
          throw e
        }
      },
    )
    t.after(f.cleanup)
    t.after(release)
    f.hub.readMergeRequest = async () => raw
    if (mode === 'long')
      f.transport.beforePost = () => {
        if (f.postAttempts.length === 2) throw Object.assign(new Error('offline'), { code: 'ECONNRESET' })
      }
    // Leave all initial results on disk but don't schedule work or send a report.
    const gap =
      mode === 'restart'
        ? t.mock.method(f.hub.native!.dispatches.analysis, 'followup', () => ['not-launched'])
        : undefined
    f.submit('auto-review', url)
    await until(() => f.cards.length === 1)
    assert.match(f.cards[0].content, /交叉复核.*另计用量/)
    await f.decide(0)
    const history = () => f.hub.native!.dispatches.history(f.session)
    await until(() => history().filter((r) => r.state === 'done').length === 2 || errors.length > 0)
    assert.deepEqual(errors, [])
    assert.equal(f.posts.length, 0)
    assert.equal(later.length, 0)
    if (mode === 'scope') {
      // The requesting agent is still authorized, but the target route has changed.
      const targets = f.runtime.privateTargets.bind(f.runtime)
      f.runtime.privateTargets = () => ({ ...targets(), gatewayModel: 'changed' })
    }
    if (mode === 'corrupt') {
      const first = history().find((r) => r.agent === 'claude')!
      f.store.db
        .prepare(
          "UPDATE runtime_messages SET json=json_set(json,'$.text','替换') WHERE session=? AND json_extract(json,'$.role')='agent'",
        )
        .run(first.target)
    }
    if (mode === 'cancel') {
      const target = history().find((r) => r.agent === 'opencode')!
      f.hub.native!.dispatches.analysis.control(
        f.session,
        target.id,
        target.target,
        'stop',
        new Set(history().map((r) => r.target)),
      )
    }
    release()
    if (gap) {
      await until(() => gap.mock.callCount() === 1)
      assert.equal(f.posts.length, 0)
      await f.restart()
      await until(() => f.posts.length === 1)
      assert.match(f.posts[0].text, /交叉复核未启动/)
      await f.restart()
      assert.equal(f.posts.length, 1)
      assert.equal(initial.length, 3)
      assert.equal(later.length, 0)
      assert.equal(calls, 1)
      return
    }
    await until(() => f.posts.length > 0 || errors.length > 0)
    assert.deepEqual(errors, [])
    const expected =
      mode === 'mutual' || mode === 'long'
        ? ['claude', 'codex']
        : mode === 'none' || mode === 'scope' || mode === 'corrupt' || mode === 'cancel'
          ? []
          : ['codex']
    assert.equal(calls, 1)
    assert.deepEqual(later.sort(), expected)
    assert.equal(f.cards.length, 1)
    await until(() => !f.hub.outbox?.pending().length)
    assert.equal(checkReport(f), mode === 'long' ? 2 : 1)
    if (mode === 'long') {
      assert.deepEqual(f.postAttempts, [f.posts[0].uuid, f.posts[1].uuid, f.posts[1].uuid])
      assert.equal(calls, 1)
      assert.equal(initial.length, 3)
      assert.equal(later.length, 2)
    }
    const tasks = history()
    assert.equal(tasks.length, 3 + expected.length)
    assert.ok(tasks.every((r) => r.completed === tasks.length && r.total === tasks.length))
    if (mode === 'group') {
      assert.match(contexts[0], /核对claude的调用方/)
      assert.match(contexts[0], /核对opencode的调用方/)
      assert.doesNotMatch(contexts[0], /初审codex/)
      assert.match(f.posts[0].text, /交叉复核.*复核已找到反例/s)
    }
    if (mode === 'failed') assert.match(f.posts[0].text, /结论不完整/)
    if (mode === 'scope' || mode === 'corrupt') assert.match(f.posts[0].text, /交叉复核未启动/)
  })
