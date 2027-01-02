import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test(
  'a reviewed policy compiles reads for the bound target and fails closed on drift',
  { skip: process.platform === 'win32' },
  async (t) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'egri-read-policy-')))
    const file = join(home, 'provider.mjs')
    const old = { ...process.env }
    t.after(() => {
      for (const name of ['HOME', 'EGRI_ENVIRONMENT_PLUGIN']) {
        if (old[name] === undefined) delete process.env[name]
        else process.env[name] = old[name]
      }
      rmSync(home, { recursive: true, force: true })
    })
    process.env.HOME = home
    process.env.EGRI_ENVIRONMENT_PLUGIN = file
    const policy = `
    export const skill='sample-observer'
    export const script='inspect.sh'
    export const allowNative=true
    export const transport='skill'
    export const readOnly={
      description:'Inspect the sample.',
      async execute(command,{scope, read, snapshot}) {
        if(command.startsWith('view ')) return (await snapshot([['date']]))+' '+command.slice(5)
        if(command==='sample') return read([['printf','%s',scope]])
        if(command==='quoted') return read([['printf','%s',"it's $(false)"],['cat']])
        if(command==='empty') return 'not evidence'
        if(command==='invalid') return read([['/invalid']])
        if(command==='multiple') {
          await read([['date']])
          return read([['date']])
        }
        throw Error('provider internal detail')
      }
    }
  `
    writeFileSync(file, policy, { mode: 0o600 })
    const root = join(home, '.claude/skills/sample-observer')
    const config = join(home, '.config/egri')
    mkdirSync(join(root, 'scripts'), { recursive: true })
    mkdirSync(config, { recursive: true })
    const id = 'a9'.repeat(12)
    const script = 'set -e\ntest "$1" = "' + id + '"\neval "$2"'
    const scriptFile = join(root, 'scripts/inspect.sh')
    writeFileSync(join(root, 'SKILL.md'), '---\ndescription: Example\n---\nPrivate instructions')
    writeFileSync(scriptFile, script)
    writeFileSync(
      join(config, 'sample-observer.skill.sha256'),
      createHash('sha256').update(script).digest('hex'),
      { mode: 0o600 },
    )
    const { environmentTool } = await import('../server/assistant-environment.ts')
    const { assistantReads } = await import('../server/assistant-reads.ts')
    const { bindGroupEnvironment, groupEnvironment } = await import('../server/group-environment.ts')
    const { assistantDefaults } = await import('../shared.ts')
    const signal = AbortSignal.timeout(10000)
    const owner = environmentTool(id, signal, () => signal.throwIfAborted(), root)
    const access = assistantReads(
      { roots: [], question: 'env_id=' + id, bashNetwork: true, valid: () => true },
      signal,
      home,
      { directory: root, names: new Set(), roots: [], env: {}, environmentSkill: root },
    )
    assert.match(
      access.tools.find((t) => t.schema.name === 'readonly_bash')!.schema.description,
      /禁止联网/,
    )
    assert.ok(access.tools.some((t) => t.schema.name === 'environment_status'))
    assert.equal((await owner.call({ command: 'sample' })).trim(), 'owner')
    assert.equal((await owner.call({ command: 'quoted' })).trim(), "it's $(false)")
    const pinned = await groupEnvironment(home)
    assert.ok(pinned)
    let live = true
    const group = await bindGroupEnvironment(
      home,
      pinned.digest,
      'env_id=' + id,
      () => live,
      assistantDefaults,
    )
    assert.ok(group)
    const normal = group.action(signal)
    let samples = 0
    const observe = async () => 'reading ' + ++samples
    const first = group.action(signal, observe)
    assert.match(await first.call({ command: 'help' }), /Inspect the sample/)
    assert.equal(await first.call({ command: 'view a' }), 'reading 1 a')
    assert.match(await first.call({ command: 'view b' }), /复用[^\n]*\nreading 1 b/)
    assert.equal(await first.call({ command: 'view c', fresh: true }), 'reading 2 c')
    assert.equal(await group.action(signal, observe).call({ command: 'view d' }), 'reading 3 d')
    assert.equal(await first.call({ command: 'sample' }), 'reading 4')
    assert.equal(await first.call({ command: 'sample' }), 'reading 5')
    live = false
    await assert.rejects(first.call({ command: 'view a' }), /grant revoked/)
    live = true
    let failed = 0
    const retry = group.action(signal, async () => (failed++ ? 'safe' : 'password=example'))
    await assert.rejects(retry.call({ command: 'view a' }), /unsafe output/)
    assert.equal(await retry.call({ command: 'view b' }), 'safe b')
    assert.equal((await normal.call({ command: 'sample' })).trim(), 'group')
    let calls = 0
    const tool = group.action(signal, async (_script, _root, target, command) => {
      assert.equal(target, id)
      assert.equal(command, "'printf' '%s' 'group'")
      calls++
      return 'password=example'
    })
    for (const raw of [
      { query: 'status' },
      { command: 'sample', id },
      { command: 'sample\nother' },
      { command: 'empty' },
      { command: 'invalid' },
    ])
      await assert.rejects(tool.call(raw))
    await assert.rejects(tool.call({ command: 'unsupported' }), /^Error: rejected environment command$/)
    assert.equal(calls, 0)
    await assert.rejects(tool.call({ command: 'sample' }), /unsafe output/)
    assert.equal(calls, 1)
    const revoke = group.action(signal, async () => {
      calls++
      live = false
      return 'discard'
    })
    await assert.rejects(revoke.call({ command: 'multiple' }), /grant revoked/)
    assert.equal(calls, 2)
    live = true
    writeFileSync(scriptFile, script + '\n')
    assert.equal(await groupEnvironment(home), undefined)
    await assert.rejects(owner.call({ command: 'sample' }))
    writeFileSync(scriptFile, script)
    assert.equal((await groupEnvironment(home))?.digest, pinned.digest)
    writeFileSync(file, policy + '\n')
    assert.equal(await groupEnvironment(home), undefined)
    await assert.rejects(owner.call({ command: 'sample' }))
    await assert.rejects(normal.call({ command: 'sample' }))
  },
)
