import { environmentFixture, envId } from './group-environment-fixture.ts'
import { codeProject } from './code-project.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { repositorySearch } from '../server/code/repository-search.ts'
import { CodeSharing } from '../server/code/sharing.ts'
import { turnActions } from '../server/assistant-actions.ts'
import type { Runtime } from '../server/runtime/manager.ts'
import type { SharedRepository } from '../shared.ts'

const phrase = 'delivery slot no longer available'
const implementation = [
  'package shipment',
  'func Authenticate() {',
  '  client.APIKey = user.APIKey',
  '  print("WITHHELD")',
  '}',
  'func PlaceOrder() {',
  '  if reserveSlot() { return }',
  ...Array(24).fill('  // tracking'),
  '  panic("' + phrase + '")',
  '}',
  'func Private() {',
  '  cookie = readCookie()',
  '  print("HIDDEN")',
  '}',
].join('\n')
function publish(p: ReturnType<typeof codeProject>): SharedRepository {
  p.put('src/dispatch.go', implementation)
  return {
    name: 'orders',
    directory: p.directory,
    commit: p.commit(),
    visible: true,
    groups: [],
    members: [],
  }
}

test('diagnostic literals find the guarded branch in a mixed source file without exposing filtered functions', async (t) => {
  const p = codeProject()
  t.after(p.dispose)
  for (let i = 0; i < 36; i++)
    p.put('delivery-slot-' + i + '.go', 'package shipment\n// delivery available')
  p.put('src/unsafe.go', implementation + '\nconst password = "EXAMPLE-DO-NOT-SHARE"')
  const repo = publish(p)
  const signal = new AbortController().signal
  for (const q of [phrase, '"' + phrase + '"', '怎么处理【' + phrase + '】']) {
    const parts = await repositorySearch(repo, q, signal)
    assert.equal(parts[0]?.path, 'src/dispatch.go')
    assert.match(parts[0].text, /func PlaceOrder.*reserveSlot.*delivery slot no longer available/s)
    assert.equal(parts[0].start + parts[0].text.split('\n').findIndex((s) => s.includes('panic')), 32)
    assert.doesNotMatch(JSON.stringify(parts), /APIKey|WITHHELD|HIDDEN|unsafe\.go|readCookie/)
  }
  assert.deepEqual(await repositorySearch(repo, 'Authenticate', signal), [])
})

test('one live discussion can combine authorized evidence and cite it without leaking it into group memory', async (t) => {
  const f = environmentFixture()
  const p = codeProject()
  t.after(f.close)
  t.after(p.dispose)
  await f.defaults('skill', [])
  await f.change('grant', ['oc_red'])
  const repo = publish(p)
  const runtime = { checkProject: (dir: string) => assert.equal(dir, p.directory) } as Runtime
  f.hub.sharing = new CodeSharing(f.hub, runtime)
  f.store.repositoryAccess.put({ id: f.bot, revision: '1', repositories: [repo] })
  const signal = new AbortController().signal
  let calls = 0
  f.hub.personal = async (job) => {
    calls++
    const { environment, repository } = job.nativeSkills!
    assert.ok(environment && repository && !job.reuse)
    assert.match(job.system!, /交叉验证/)
    const remote = environment.action(signal, async () => 'order-worker')
    const res = await remote.call({ query: 'pods' })
    assert.match(res, /order-worker/)
    const data = await repository.action.call({
      targets: [{ repository: repo.name }],
      query: phrase,
      topic: 'orders',
    })
    const source = JSON.parse(data)[0].passages[0]
    assert.match(source.text, /reserveSlot/)
    const turn = turnActions(
      ['egri_sources'],
      (selection) => repository.valid() && !!repository.references({ egri_sources: selection })?.length,
    )
    const cite = (id: number) => turn.tools[0].call({ action: 'code', references: [id] })
    await cite(source.id)
    const same = JSON.parse(
      await repository.action.call({ targets: [{ repository: repo.name }], query: phrase }),
    )[0].passages[0]
    assert.equal(same.seen, true)
    assert.equal(same.id, source.id)
    assert.equal(same.text, undefined)
    const other = JSON.parse(
      await repository.action.call({ targets: [{ repository: repo.name }], query: 'lookupInvoice' }),
    )[0].passages[0]
    await turn.tools[0].call({ action: 'code', references: [source.id, other.id] })
    await assert.rejects(cite(999))
    await assert.rejects(turn.tools[0].call({ action: 'reply', references: [] }))
    return turn.finish({ answer: 'order-worker 正在运行，预订失败时会返回此错误。' })
  }
  const ask = (chat: string) => f.query(chat, signal, '环境 ID ' + envId + '，订单失败是为什么？')
  const result = await ask('oc_blue')
  assert.equal(calls, 1)
  assert.match(result?.answer ?? '', /order-worker.*参考文件.*src\/dispatch.go:/s)
  assert.match(result?.answer ?? '', /invoice.ts:/)
  assert.deepEqual(f.store.notebook.list(f.bot), [])
  f.hub.personal = async (job) => {
    assert.ok(job.nativeSkills?.repository && !job.nativeSkills.environment)
    assert.doesNotMatch(job.system!, /交叉验证/)
    return { answer: '仅能核对源码' }
  }
  assert.equal((await ask('oc_red'))?.answer, '仅能核对源码')
  f.store.repositoryAccess.delete(f.bot)
  f.hub.personal = async (job) => {
    assert.ok(job.nativeSkills?.environment && !job.nativeSkills.repository)
    assert.doesNotMatch(job.system!, /交叉验证/)
    return { answer: '仅能核对环境' }
  }
  assert.equal((await ask('oc_blue'))?.answer, '仅能核对环境')
})
