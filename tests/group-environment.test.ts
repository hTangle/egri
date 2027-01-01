import { environmentFixture, envId, envName, request } from './group-environment-fixture.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { permits } from '../server/assistant-security.ts'
import { groupRemoteQuery } from '../server/group-environment.ts'
import { saveGrant } from '../server/group-skill-grants.ts'
import { discoverGroupSkills } from '../server/group-skills.ts'

test('environment adapter has separate grants, retains exclusions and never shares plugin documentation', async (t) => {
  const f = environmentFixture()
  t.after(f.close)
  await f.defaults('skill', [])
  assert.equal((await discoverGroupSkills(f.home)).has(envName), false)
  const card = async () => (await f.catalog()).skills[0]
  assert.equal((await card()).status, 'available')
  saveGrant(f.store, f.bot, envName, 'f'.repeat(64), ['oc_red'])
  assert.equal((await card()).status, 'changed')
  assert.deepEqual((await card()).environment, { label: 'sample-site', verified: true, saved: true })
  assert.ok(!JSON.stringify(await card()).includes('DO_NOT_SHARE'))
  assert.equal(await f.turn(), undefined)
  await f.save('grant', [envName], [], 403)
  await f.change('grant', ['oc_red'])
  assert.equal((await card()).status, 'granted')
  const original = await f.turn()
  assert.ok(original?.environment)
  assert.equal(original.skills.size, 0)
  assert.ok((await f.turn('oc_future'))?.environment)
  for (const chat of ['dm', 'oc_muted', 'oc_red']) assert.equal(await f.turn(chat), undefined)
  await f.change('revoke')
  assert.equal(original.valid(), false)
  assert.equal((await card()).status, 'available')
  assert.deepEqual((await card()).excluded, ['oc_red'])
  assert.equal(await f.turn(), undefined)
  await f.change('grant', [])
  await f.defaults('skill', ['oc_blue'])
  assert.equal(await f.turn(), undefined)
  await f.defaults('skill', null)
  assert.equal(await f.turn('oc_future'), undefined)
  await f.defaults('skill', [])
  const old = await f.turn()
  f.install('exit 92', false)
  assert.equal(old?.valid(), false)
  assert.equal((await card()).environment?.verified, false)
  await f.change('grant', [], 409)
  assert.equal(await f.turn(), undefined)
  f.install('exit 92')
  assert.equal((await card()).status, 'changed')
  assert.equal(await f.turn(), undefined)
})

test('group environment needs an explicit mention and one ID, and revalidates in-flight access', async (t) => {
  const f = environmentFixture()
  t.after(f.close)
  await f.defaults('skill', [])
  await f.change('grant')
  for (const q of [
    '查上个环境',
    '> ' + request,
    '~~~\n' + request + '\n~~~',
    request + ' env_id=' + 'b'.repeat(24),
  ])
    assert.equal(await f.turn('oc_blue', q), undefined)
  for (const args of [{ mention: false }, { group: false }, { chat: 'oc_red' }])
    assert.equal(await f.turn('oc_blue', request, args), undefined)
  const env = (await f.turn('oc_blue', 'https://example.invalid/?env_id=' + envId))!.environment!
  const signal = new AbortController().signal
  let calls = 0
  const action = env.action(signal, async (_s, _r, id, cmd) => {
    calls++
    assert.equal(id, envId)
    assert.match(cmd, /get pods/)
    await f.change('exclude', ['oc_blue'])
    await f.change('exclude', [])
    return 'node-9'
  })
  for (const q of [
    { query: 'pods', command: 'ls' },
    { query: 'pods', id: envId },
    { query: 'pods', filter: '*' },
  ])
    await assert.rejects(action.call(q))
  assert.equal(calls, 0)
  await assert.rejects(action.call({ query: 'pods' }), /revoked/)
  await assert.rejects(action.call({ query: 'pods' }), /revoked/)
  assert.equal(calls, 1)
  assert.ok((await f.turn())?.environment)
})

test('group operations are typed, read-only and do not expose raw logs, credentials or arbitrary resources', async (t) => {
  const f = environmentFixture()
  t.after(f.close)
  await f.defaults('skill', [])
  await f.change('grant')
  const env = (await f.turn())!.environment!
  const q = { query: 'logs', namespace: 'demo', pod: 'api-1' }
  for (const op of ['environment_status', 'readonly_bash', 'egri_dispatch'])
    assert.equal(permits('group', op), false)
  assert.equal(permits('owner', 'group_environment'), false)
  assert.equal(permits('group', 'group_environment'), true)
  for (const input of [
    { query: 'ssh' },
    { query: 'secrets' },
    { query: 'write' },
    { query: 'events', host: 'host' },
    { query: 'nodes', selector: 'x=y;ls' },
    { ...q, pod: '--help' },
    { ...q, namespace: '/' },
    { ...q, lines: 301 },
    { ...q, path: '.ssh' },
    { query: 'journal', unit: '$(ls)' },
  ])
    assert.throws(() => groupRemoteQuery(input))
  assert.doesNotMatch(groupRemoteQuery({ ...q, query: 'placement' }), /secret|env|volumes|args|manifest/i)
  assert.doesNotMatch(groupRemoteQuery({ query: 'events' }), /message/)
  assert.match(groupRemoteQuery(q), /awk/)
  const call = (data: string, args: object = q) =>
    env.action(new AbortController().signal, async () => data).call(args)
  await assert.rejects(call('plain log line'))
  await assert.rejects(call('password=' + 'x'.repeat(14), { query: 'pods' }))
  const counts = 'lines=3 fatal=0 error=1 warn=0 timeout=1 oom=0'
  assert.equal(await call(counts), counts)
  assert.match(await call('api-1   Running node-99', { query: 'pods' }), /node-99/)
})

test('real group path omits unshared tools and strips incidental internal labels', async (t) => {
  const f = environmentFixture()
  t.after(f.close)
  await f.defaults('skill', [])
  await f.change('grant', ['oc_red'])
  const signal = new AbortController().signal
  f.hub.personal = async (job) => {
    assert.ok(job.nativeSkills?.environment)
    assert.ok(!job.reuse && !job.assistantTools?.includes('egri_topics'))
    return { answer: 'local:group_environment ' + envName + ' ' + envId + ' node-103' }
  }
  const result = await f.query('oc_blue', signal)
  assert.match(result?.answer ?? '', /node-103/)
  assert.doesNotMatch(result!.answer!, new RegExp([envId, envName, 'group_environment'].join('|')))
  f.hub.personal = async (job) => {
    assert.ok(!job.nativeSkills?.environment)
    return { answer: 'no query' }
  }
  assert.equal((await f.query('oc_red', signal))?.answer, 'no query')
})

test(
  'the native group guard checks final host, port, account, options and command without connecting',
  { skip: process.platform === 'win32' },
  async () => {
    const { spawnSync } = await import('node:child_process')
    const { groupConnectionGuard } = await import('../server/legacy-environment.ts')
    const query = groupRemoteQuery({ query: 'pods', filter: 'demo' })
    const path = 'export PATH=/usr/bin:/bin'
    const host = 'demo@server.invalid'
    const accepts = (
      destination = host,
      cmd = query,
      opts = ['-o', 'LogLevel=ERROR'],
      port = '22',
      id = envId,
      prelude = path,
    ) => {
      const r = spawnSync(
        '/bin/bash',
        [
          '--noprofile',
          '--norc',
          '-c',
          groupConnectionGuard + '\nshift 2; egri_check_ssh "$@"',
          'test',
          envId,
          query,
          ...opts,
          '-p',
          port,
          destination,
          cmd,
        ],
        {
          env: {
            SSH_PORT: '22',
            SHELL_USER: 'demo',
            DEPLOY_MACHINE: 'server.invalid',
            ENV_ID: id,
            EXPORT_PATH: prelude,
          },
        },
      )
      return r.status === 0
    }
    assert.ok(accepts())
    assert.ok(accepts(host, path + ' && ' + query))
    assert.ok(!accepts('other@server.invalid'))
    assert.ok(!accepts('demo@other.invalid'))
    assert.ok(!accepts(host, query, [], '80'))
    assert.ok(!accepts(host, query, [], '22', 'a'.repeat(24)))
    assert.ok(!accepts(host, query + '; date'))
    assert.ok(
      !accepts(host, 'export PATH=/bin; date && ' + query, [], '22', envId, 'export PATH=/bin; date'),
    )
    assert.ok(!accepts(host, query, ['-o', 'LocalCommand=date']))
  },
)
