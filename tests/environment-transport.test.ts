import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

process.env.EGRI_ENVIRONMENT_PLUGIN = fileURLToPath(
  new URL('./fixtures/skill-transport.mjs', import.meta.url),
)
const { environmentTool } = await import('../server/assistant-environment.ts')
const { groupEnvironment, bindGroupEnvironment } = await import('../server/group-environment.ts')
const { assistantDefaults } = await import('../shared.ts')
const id = 'ba'.repeat(12)
const status = { query: 'status', includeDisk: false }
const adapter = `set -e
test "$1" = "${id}" && test "$HOME" = "$TMPDIR" || exit 11
[[ -z "$EGRI_TEST_ENV_VALUE" ]] || exit 12
echo "do-not-share $HOME $1 $2"
echo "do-not-share" >&2
uptime() { echo "running"; }
df() { echo "disk"; }
free() { echo "memory"; }
kubectl() { printf 'normal\\nerror\\nwarning\\n'; }
eval "$2"
echo "do-not-share"
`

function fixture(t: TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'egri-query-test-')))
  const old = { ...process.env }
  t.after(() => {
    for (const k of ['HOME', 'TMPDIR', 'EGRI_TEST_ENV_VALUE']) {
      if (old[k] === undefined) delete process.env[k]
      else process.env[k] = old[k]
    }
    rmSync(home, { recursive: true, force: true })
  })
  process.env.HOME = home
  process.env.TMPDIR = home
  process.env.EGRI_TEST_ENV_VALUE = 'do-not-share'
  const root = join(home, '.claude/skills/sample-query')
  const config = join(home, '.config/egri')
  mkdirSync(join(root, 'scripts'), { recursive: true })
  mkdirSync(config, { recursive: true })
  writeFileSync(join(root, 'SKILL.md'), '---\ndescription: example\n---\nTest')
  const pin = join(config, 'sample-query.skill.sha256')
  function install(script = adapter, file = pin) {
    writeFileSync(join(root, 'scripts/read.sh'), script)
    writeFileSync(file, createHash('sha256').update(script).digest('hex'), { mode: 0o600 })
  }
  const owner = (signal = AbortSignal.timeout(5000)) =>
    environmentTool(id, signal, () => signal.throwIfAborted(), root)
  const clean = () =>
    assert.deepEqual(
      readdirSync(home).filter((n) => n.startsWith('egri-query-')),
      [],
    )
  return { home, root, pin, install, owner, clean }
}

test('skill-owned connection only returns framed output, without ambient configuration', async (t) => {
  const f = fixture(t)
  f.install()
  const tool = f.owner()
  for (const raw of [
    { query: 'ssh' },
    { ...status, command: 'other' },
    { ...status, host: 'untrusted' },
    { query: 'logs', namespace: 'demo', pod: 'x; date' },
    { ...status, env_id: id },
  ])
    assert.match(await tool.call(raw), /参数有误/)
  assert.equal((await tool.call(status)).trim(), 'running\nmemory')
  assert.equal((await tool.call({ query: 'status' })).trim(), 'running\ndisk\nmemory')
  f.install(
    adapter.replace(
      'echo "memory"',
      'echo "$HOME/example"; echo "' + id + '"; echo "password=do-not-share"',
    ),
  )
  const value = await f.owner().call(status)
  assert.match(value, /running/)
  assert.doesNotMatch(value, new RegExp('do-not-share|egri-query-|' + id))
  f.clean()
})

test('a missing or changed approval never falls back to a registry or another transport', async (t) => {
  const f = fixture(t)
  f.install(adapter, f.pin.replace('.skill.sha256', '.sha256'))
  assert.match(await f.owner().call(status), /未执行/)
  assert.equal(await groupEnvironment(f.home), undefined)
  f.install()
  const approved = await groupEnvironment(f.home)
  assert.ok(approved)
  writeFileSync(join(f.root, 'scripts/read.sh'), adapter + '\n')
  assert.match(await f.owner().call(status), /未执行/)
  assert.equal(await groupEnvironment(f.home), undefined)
  f.install(adapter + '\n')
  assert.equal(
    await bindGroupEnvironment(f.home, approved.digest, 'env_id=' + id, () => true, assistantDefaults),
    undefined,
  )
})

test('ignored, duplicate, partial and failed results cannot leak a banner, an error or earlier output', async (t) => {
  const f = fixture(t)
  for (const body of [
    'echo do-not-share',
    adapter + 'eval "$2"',
    adapter + 'exit 255',
    adapter.replace('eval "$2"', 'eval "$2" | head -3'),
  ]) {
    f.install(body)
    const action = f.owner()
    const text = await action.call(status)
    assert.match(text, /未返回完整|执行失败/)
    assert.doesNotMatch(text, /running|do-not-share|memory|EGRI_|SSH/)
    assert.equal(await action.call(status), text)
    f.clean()
  }
})

test('group queries through the same adapter exclude disk details, raw log lines and revoked output', async (t) => {
  const f = fixture(t)
  f.install()
  let granted = true
  const env = await groupEnvironment(f.home)
  const binding = await bindGroupEnvironment(
    f.home,
    env!.digest,
    'env_id=' + id,
    () => granted,
    assistantDefaults,
  )
  const a = binding!.action(AbortSignal.timeout(5000))
  assert.match(a.schema.description, /availability/)
  const diagnostic = { query: 'diagnose', name: 'availability', pod: 'demo', namespace: 'web' }
  assert.match(await a.call(diagnostic), /events\n[\s\S]*logs\nlines=3 fatal=0 error=1/)
  for (const patch of [{ command: 'date' }, { steps: ['status'] }, { name: 'unknown' }, { pod: ';true' }]) {
    await assert.rejects(a.call({ ...diagnostic, ...patch }))
  }
  assert.equal((await a.call({ query: 'status', includeDisk: true })).trim(), 'running\nmemory')
  assert.equal(
    (await a.call({ query: 'logs', pod: 'demo', namespace: 'web' })).trim(),
    'lines=3 fatal=0 error=1 warn=1 timeout=0 oom=0',
  )
  const pending = a.call(status)
  granted = false
  await assert.rejects(pending, /revoked/)
  f.clean()
})

test('cancelling the provider removes its private scratch directory and stops the command', async (t) => {
  const f = fixture(t)
  f.install('touch started; exec sleep 10')
  const ctl = new AbortController()
  const pending = f.owner(ctl.signal).call(status)
  for (let i = 0; i < 100 && !existsSync(join(f.root, 'started')); i++) await delay(10)
  ctl.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.ok(existsSync(join(f.root, 'started')))
  f.clean()
})
