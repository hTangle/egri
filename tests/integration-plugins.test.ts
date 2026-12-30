import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

function check(source: string, env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: resolve(import.meta.dirname, '..'),
    encoding: 'utf8',
    timeout: 10000,
    env: { PATH: process.env.PATH, ...env },
  })
}

test('No server plugin is discovered from a repository or a message', () => {
  const result = check(`
    import {reviewLinks,readDiff} from './server/code/merge-request.ts'
    import {environmentPlugin, gatewayPlugin} from './server/integration-plugins.ts'
    import assert from 'node:assert/strict'
    assert.deepEqual(reviewLinks("https://git.example.invalid/a/b/merge_requests/1"),[])
    assert.equal(environmentPlugin,undefined)
    assert.equal(gatewayPlugin,undefined)
    await assert.rejects(readDiff({repo:"a/b",number:1},new AbortController().signal))
  `)
  assert.equal(result.status, 0, result.stderr)
})

test('Reject relative, linked and malformed provider modules without printing their contents', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'egri-provider-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'review.mjs'),
    link = join(dir, 'link.mjs')
  writeFileSync(file, "export const host='private-marker.invalid/path'; export async function readDiff(){}")
  symlinkSync(file, link)
  for (const path of ['./tests/fixtures/review.mjs', file, link]) {
    const result = check("import './server/integration-plugins.ts'", { EGRI_REVIEW_PLUGIN: path })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /EGRI_REVIEW_PLUGIN/)
    assert.doesNotMatch(result.stderr, /private-marker/)
  }
})

test('A configured provider preserves routing and permission fields across an upgrade and rollback', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'egri-site-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const gateway = join(dir, 'gateway.mjs')
  const environment = join(dir, 'environment.mjs')
  writeFileSync(
    gateway,
    `
    export const provider='sample'
    export const modelSetting='EGRI_PRIVATE_SAMPLE_MODEL'
    export const sessionAlias='codexSampleModel'
    export const usage = {enabledSetting:'EGRI_SAMPLE_USAGE',file:'/var/example/usage.jsonl'}
  `,
    { mode: 0o600 },
  )
  writeFileSync(
    environment,
    `
    export const permissionAlias='cluster'
    export const skill='sample-read'
    export const script='sample.sh'
    export async function resolveTarget(){throw Error('no network')}
  `,
    { mode: 0o600 },
  )
  const result = check(
    `
    import assert from 'node:assert/strict'
    import {DatabaseSync} from 'node:sqlite'
    import {Records} from './server/store.ts'
    import {History} from './server/runtime/history/index.ts'
    import {gatewaySettings} from './server/integration-plugins.ts'
    import {gatewayArgs} from './server/runtime/codex.ts'
    import {privateOpenCodeConfig} from './server/runtime/private-opencode.ts'
    const db=new DatabaseSync(':memory:')
    const sessions=new Records(db,'runtime_sessions')
    const bots=new Records(db,'bots')
    const old={id:'old',agent:'codex',directory:'/demo',nativeId:'saved',model:'a',codexSampleModel:'a'}
    db.prepare('INSERT INTO runtime_sessions VALUES(?,?)').run('old',JSON.stringify(old))
    const read=sessions.get('old')
    assert.equal(read.codexGatewayModel,'a')
    assert.equal(read.codexSampleModel,undefined)
    assert.deepEqual(sessions.all(),[read])
    assert.deepEqual(new History({db}, sessions).lookup(old,'saved'),read)
    sessions.put(read)
    assert.deepEqual(JSON.parse(db.prepare('SELECT json FROM runtime_sessions').get().json), old)
    const original={id:'demo',assistantTools:{cluster:false,bash:true},prompt:'cluster'}
    db.prepare('INSERT INTO bots VALUES(?,?)').run('demo', JSON.stringify(original))
    const bot=bots.get('demo')
    assert.deepEqual(bot.assistantTools,{environment:false,bash:true})
    bots.put(bot)
    assert.deepEqual(JSON.parse(db.prepare('SELECT json FROM bots').get().json),original)
    assert.throws(()=>bots.put({...bot,assistantTools:{cluster:true,environment:false}}),/Conflicting/)
    assert.equal(bots.get('demo').assistantTools.environment,false)
    db.close()
    assert.deepEqual(gatewaySettings({EGRI_PRIVATE_SAMPLE_MODEL:'a',EGRI_SAMPLE_USAGE:'1'}),
      {privateGatewayModel:'a',gatewayUsage:'/var/example/usage.jsonl'})
    assert.deepEqual(gatewaySettings({EGRI_PRIVATE_GATEWAY_MODEL:'b',EGRI_PRIVATE_SAMPLE_MODEL:'a',EGRI_SAMPLE_USAGE:'1',EGRI_GATEWAY_USAGE_FILE:''}),
      {privateGatewayModel:'b',gatewayUsage:undefined})
    assert.ok(gatewayArgs.includes('model_provider="egri_sample"'))
    const layer = baseURL => [{type:'document',info:{providers:{sample:{settings:{baseURL}}}}}]
    assert.throws(()=>privateOpenCodeConfig([], 'sample/a'),/missing gateway/)
    assert.throws(()=>privateOpenCodeConfig(layer('https://example.invalid'), 'sample/a'),/unexpected gateway/)
    const selected=privateOpenCodeConfig(layer('http://127.0.0.1:3425/v1'), 'sample/a')
    assert.equal(JSON.parse(selected).model,'sample/a')
  `,
    { EGRI_GATEWAY_PLUGIN: gateway, EGRI_ENVIRONMENT_PLUGIN: environment },
  )
  assert.equal(result.status, 0, result.stderr)
})

test('Invalid gateway names cannot change configuration syntax or select another setting', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'egri-gateway-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'provider.mjs')
  for (const properties of [
    { provider: 'example.name' },
    { provider: 'demo', modelSetting: 'ADMIN_KEY' },
    { provider: 'demo', sessionAlias: 'model' },
  ]) {
    writeFileSync(file, 'export const {provider,modelSetting,sessionAlias}=' + JSON.stringify(properties), {
      mode: 0o600,
    })
    const result = check("import './server/integration-plugins.ts'", { EGRI_GATEWAY_PLUGIN: file })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /EGRI_GATEWAY_PLUGIN/)
    assert.doesNotMatch(result.stderr, /ADMIN_KEY|example\.name/)
  }
})
