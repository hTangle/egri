import { environmentFixture, envId, request } from './group-environment-fixture.ts'
import { hash } from '../server/store.ts'
import { checkPod } from '../server/environment-checks.ts'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'

const signal = new AbortController().signal
async function group(t: TestContext) {
  const f = environmentFixture()
  t.after(f.close)
  const bot = f.store.bots.get(f.bot)!
  for (const rule of [bot.defaultGroupRule!, ...bot.rules]) rule.groupContext = true
  f.store.bots.put(bot)
  await f.defaults('skill', [])
  await f.change('grant')
  return f
}
const again = '请去环境里直接测试一下'
const topic = { threadId: 'one' }
const chat = 'oc_blue'

test('a successful read binds only the original group and topic, across senders and time', async (t) => {
  const f = await group(t)
  const turn = await f.turn(chat, request, { ...topic, created: 1 })
  assert.ok(turn?.environment)
  assert.ok(!(await f.turn(chat, again, topic)))
  await turn.environment.action(signal, async () => 'Running').call({ query: 'status' })
  const inherited = (await f.turn(chat, again, { ...topic, sender: 'another' }))?.environment
  assert.ok(inherited?.inherited)
  assert.ok(!JSON.stringify(inherited).includes(envId))
  assert.equal(
    await inherited
      .action(signal, async (_s, _r, id) => {
        assert.equal(id, envId)
        return 'OK'
      })
      .call({ query: 'status' }),
    'OK',
  )
  for (const other of [
    {},
    { threadId: 'two' },
    { root: 'one' },
    { ...topic, mention: false },
    { ...topic, group: false },
  ])
    assert.ok(!(await f.turn(chat, again, other)))
  assert.ok(!(await f.turn('oc_else', again, topic)))
  await f.change('exclude', [chat])
  await f.change('exclude', [])
  assert.ok(!inherited.valid())
  assert.ok(!(await f.turn(chat, again, topic)))
})

test('only a confirmed group root or answer can carry a plain conversation into a thread', async (t) => {
  const f = await group(t)
  const start = await f.turn(chat, request, { id: 'original' })
  await start!.environment!.action(signal, async () => 'ok').call({ query: 'status' })
  f.store.notebook.link(f.bot, chat, hash('original'), 'reply')
  assert.ok((await f.turn(chat, again))?.environment?.inherited)
  assert.ok(!(await f.turn(chat, again, { sender: 'another' })))
  assert.ok(!(await f.turn(chat, again, { threadId: 'no', root: 'unrelated', parent: 'reply' })))
  assert.ok((await f.turn(chat, again, { threadId: 't', root: 'original' }))?.environment?.inherited)
  assert.ok((await f.turn(chat, again, { parent: 'reply' }))?.environment?.inherited)
  await f.change('revoke')
  await f.change('grant')
  assert.ok(!(await f.turn(chat, again, { threadId: 't', root: 'original' })))
  assert.ok(!(await f.turn(chat, again)))
})

test('unverified switches cannot reuse a previous target, including in-flight reads', async (t) => {
  const f = await group(t)
  const first = await f.turn(chat, request, topic)
  await first!.environment!.action(signal, async () => 'ok').call({ query: 'status' })
  const old = (await f.turn(chat, again, topic))!.environment!
  const replacement = await f.turn(chat, 'env_id=' + 'e'.repeat(24), topic)
  await assert.rejects(old.action(signal, async () => assert.fail()).call({ query: 'status' }), /revoked/)
  await assert.rejects(
    replacement!
      .environment!.action(signal, async () => {
        throw Error('offline')
      })
      .call({ query: 'status' }),
  )
  assert.ok(!(await f.turn(chat, again, topic)))
  for (const q of [request + ' env_id=' + 'b'.repeat(24), '> ' + request, 'env_id=broken'])
    assert.ok(!(await f.turn(chat, q, topic)))
  const bot = f.store.bots.get(f.bot)!
  f.hub.saveBot(f.owner, { ...bot, enabled: false })
  assert.equal(f.store.db.prepare('select count(*) n from group_targets').get()!.n, 0)
})

const probe = { query: 'probe', namespace: 'demo', pod: 'api' }
const data = [
  '10.0.0.8|10.0.0.2|pod|Running',
  'port|api|web|8080',
  'check|api|liveness|web|/healthz',
  'check|api|readiness|8080|/readyz',
  'check|api|startup|web|/healthz',
].join('\n')
test('live probe discovery, named ports, duplicate endpoints, filters and body suppression', async () => {
  const commands: string[] = []
  const run = async (cmd: string) => {
    commands.push(cmd)
    if (cmd.startsWith('kubectl')) return data
    assert.match(cmd, /^curl -q --noproxy .*--output \/dev\/null/)
    assert.doesNotMatch(cmd, /--location|--header|--user|-L /)
    return cmd.includes('/readyz') ? '503 0.002' : '200 0.001'
  }
  const description = await checkPod({ ...probe, query: 'checks' }, run)
  assert.match(description, /readiness \/readyz/)
  assert.equal(commands.length, 1)
  const result = await checkPod(probe, run)
  assert.match(result, /healthz HTTP 200/)
  assert.match(result, /readyz HTTP 503/)
  assert.doesNotMatch(result, /10\.0\./)
  assert.equal(commands.length, 4)
  assert.doesNotMatch(await checkPod({ ...probe, kind: 'readiness' }, run), /healthz/)
  assert.doesNotMatch(
    await checkPod(probe, async (cmd) => (cmd.startsWith('kubectl') ? data : '200 0.002\nprivate')),
    /private|HTTP 200/,
  )
})
test('the model cannot supply a command, destination, HTTP inputs, or probe an unsafe address', async () => {
  for (const patch of [
    { query: 'ssh' },
    { command: 'date' },
    { url: '/' },
    { path: '/other' },
    { method: 'POST' },
    { port: 22 },
    { headers: {} },
    { namespace: 'test;id' },
    { pod: '$(id)' },
  ])
    await assert.rejects(
      checkPod({ ...probe, ...patch }, async () => assert.fail()),
      { name: 'ZodError' },
    )
  for (const raw of [
    data.replace('10.0.0.8', '127.0.0.1'),
    data.replace('10.0.0.8', '169.254.169.254'),
    data.replace('10.0.0.8', '10.0.0.2'),
    data.replace('|pod|', '|host|'),
    data.replaceAll('8080', '70000'),
    data.replaceAll(/\/(healthz|readyz)/g, '/other'),
  ]) {
    let count = 0
    await checkPod(probe, async () => {
      count++
      return raw
    })
    assert.equal(count, 1)
  }
})
test('each individual request revalidates the group grant after discovery', async (t) => {
  const f = await group(t)
  const env = (await f.turn())!.environment!
  let calls = 0
  const action = env.action(signal, async () => {
    calls++
    if (calls === 1) return data
    await f.change('revoke')
    return '200 0.001'
  })
  await assert.rejects(action.call(probe), /revoked/)
  assert.equal(calls, 2)
})
