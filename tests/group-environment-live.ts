// Run only with the opt-in model-locked gateway. No platform, SSH or real directory lookup.
import { environmentFixture, envId, envName } from './group-environment-fixture.ts'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, symlinkSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { personalAssistant } from '../server/assistant.ts'
import { deviceModel } from './device-model.ts'

const f = environmentFixture()
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-environment-')))
let gateway: Awaited<ReturnType<typeof deviceModel>> | undefined
try {
  await f.defaults('skill', [])
  await f.change('grant', ['oc_red'])
  const node = 'node-' + randomBytes(6).toString('hex')
  let calls = 0,
    excluded = false,
    leaked = false,
    received = false
  gateway = await deviceModel(dir, 'claude', 10, 60000, (body) => {
    if (
      body.includes('DO_NOT_SHARE') ||
      body.includes(envName) ||
      body.includes(f.home) ||
      (excluded && (body.includes(node) || body.includes('local:group_environment')))
    ) {
      leaked = true
      throw Error('unexpected material')
    }
    if (body.includes(node)) received = true
  })
  symlinkSync(gateway.cli, join(dir, 'claude'))
  process.env.PATH = dir + ':/usr/bin:/bin'
  process.env.HOME = join(dir, 'isolated')
  process.env.TMPDIR = dir
  f.hub.personal = async (job, ...rest) => {
    const tool = job.nativeSkills?.environment
    assert.equal(!!tool, !excluded)
    if (tool) {
      const original = tool.action
      tool.action = (signal) =>
        original(signal, async (_script, _dir, id, command) => {
          assert.equal(id, envId)
          assert.match(command, /get pods/)
          calls++
          return 'NS POD PHASE NODE OWNER\ndemo demo-api-1 Running ' + node + ' demo-api'
        })
    }
    return personalAssistant(job, ...rest)
  }
  const signal = AbortSignal.timeout(150000)
  const first = await f.query('oc_blue', signal)
  const audit = () => f.store.db.prepare('SELECT scope, tool, decision FROM assistant_audit').all()
  console.log('allowed', {
    matched: first?.answer?.includes(node),
    calls,
    received,
    leaked,
    error: !!first?.error,
    audit: audit(),
  })
  assert.ok(
    !leaked && received && calls > 0 && first?.answer?.includes(node) && !first.answer.includes(envId),
  )
  assert.ok(
    audit().some((r) => r.scope === 'group' && r.tool === 'group_environment' && r.decision === 'allowed'),
  )
  excluded = true
  const before = calls
  const second = await f.query('oc_red', signal)
  console.log('excluded', { answered: !!second?.answer, extraCalls: calls - before, leaked })
  assert.ok(!leaked && calls === before && second?.answer && !second.answer.includes(node))
  gateway.assertUsed()
  assert.ok(!readdirSync(dir).some((name) => /^egri-(view|assistant)-/.test(name)))
} finally {
  try {
    await gateway?.close()
  } finally {
    await f.close()
    rmSync(dir, { recursive: true, force: true })
  }
}
