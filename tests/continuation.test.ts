import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { realpathSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { Store, hash, secret } from '../server/store.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { type Prompt, type Output } from '../server/runtime/protocol.ts'
import { privateOpenCodeConfig } from '../server/runtime/private-opencode.ts'
import { turnUsage } from '../server/work-progress.ts'

async function until(f: () => boolean) {
  const deadline = Date.now() + 4000
  while (!f()) {
    assert.ok(Date.now() < deadline, 'timeout')
    await sleep(5)
  }
}
async function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'egri-resume-')))
  const db = join(root, 'state.sqlite'),
    key = secret(),
    text = 'first request',
    nativeId = 'same-native'
  const turns: { p: Prompt; o: Output; finish: (value?: string) => void }[] = []
  const control = { extra: '', nativeText: text, model: 'example-model', file: process.execPath }
  function open(file = db) {
    const store = new Store(file, key)
    const rt = new Runtime(store, {
      roots: [root],
      files: { claude: control.file },
      readers: {
        claude: {
          list: async () => [],
          read: async () => ({
            entry: { id: nativeId, title: 'test', preview: '', modified: 1 },
            lines: [
              { role: 'user', text: control.nativeText, time: 1 },
              ...(control.extra ? [{ role: 'agent' as const, text: control.extra, time: 2 }] : []),
            ],
          }),
        },
      },
      run: async (_, p, o, signal) => {
        o.native(nativeId)
        return new Promise<string | undefined>((finish) => {
          turns.push({ p, o, finish })
          signal.addEventListener('abort', () => finish('aborted'), { once: true })
        })
      },
    })
    return { rt, store }
  }
  let site = open()
  const token = site.store.ticket('admin')
  const guard = Object.assign(() => {}, { ticket: hash(token) })
  const id = (
    site.rt.request({
      op: 'spawn',
      id: 'local',
      agent: 'claude',
      directory: root,
      model: control.model,
      permission: 'full-access',
      confirmFullAccess: true,
    }) as { id: string }
  ).id
  t.after(async () => {
    await site.rt.shutdown()
    site.store.db.close()
    rmSync(root, { recursive: true, force: true })
  })
  site.rt.request({ op: 'send', id, text, fullAccess: true }, guard)
  await until(() => turns.length === 1)
  const first = turns[0]
  const command = 'echo step >> progress.txt'
  first.o.step('a', { name: 'Bash', input: { command }, status: 'completed', exitCode: 0 })
  const detail = () => site.rt.detail(id)
  const done = () => until(() => !detail().session.thinking)
  const restart = async (crash = false) => {
    const file = crash ? join(root, 'crash.sqlite') : db
    if (crash) site.store.db.prepare('VACUUM INTO ?').run(file)
    await site.rt.shutdown()
    site.store.db.close()
    site = open(file)
    site.rt.resumeInterrupted()
    site.rt.resumeInterrupted()
  }
  return {
    root,
    first,
    turns,
    detail,
    done,
    restart,
    control,
    id,
    command,
    token,
    get rt() {
      return site.rt
    },
    get store() {
      return site.store
    },
  }
}
test('Restart resumes the same native task once, preserving completed work and requiring a fresh approval', async (t) => {
  const f = await fixture(t)
  const turn = f.detail().session.runningTurn!
  await f.restart()
  await until(() => f.turns.length === 2)
  const { p, o, finish } = f.turns[1]
  assert.equal(p.nativeId, 'same-native')
  assert.equal(p.permission, 'default')
  assert.equal(p.model, 'example-model')
  assert.ok(!p.text.includes('first request'))
  assert.equal(f.detail().session.runningTurn, turn)
  assert.equal(f.detail().messages.filter((m) => m.role === 'user').length, 1)
  let approved = false
  o.ask(
    'req',
    'Bash',
    { command: 'echo next' },
    (ok) => {
      approved = ok
    },
    'next',
  )
  assert.equal(approved, false)
  f.rt.request({ op: 'decide', id: f.id, request: f.detail().approvals[0].id, allow: true })
  assert.equal(approved, true)
  o.step('next', { status: 'completed' })
  o.finish('ok', 'done')
  finish()
  await f.done()
  assert.equal(f.detail().session.continuation?.state, 'completed')
  assert.equal(turnUsage(f.store, f.id, turn).state, 'done')
  await f.restart()
  assert.equal(f.turns.length, 2)
})
test('Unexpected exit blocks a repeated command even when the model changes the description', async (t) => {
  const f = await fixture(t)
  f.first.o.processExited!()
  f.first.finish('exit')
  await until(() => f.turns.length === 2)
  f.turns[1].o.ask('again', 'Bash', { command: f.command, description: 'different' }, () =>
    assert.fail('duplicate'),
  )
  await f.done()
  assert.equal(f.detail().approvals.length, 0)
  assert.match(f.detail().messages.at(-1)!.text, /重复/)
  await f.restart()
  assert.equal(f.turns.length, 2)
})
test('A crash snapshot has no graceful shutdown hook. Reopening twice cannot fork the same job', async (t) => {
  const f = await fixture(t)
  await f.restart(true)
  await until(() => f.turns.length === 2)
  const { p, o, finish } = f.turns[1]
  assert.ok(p.continuation)
  assert.equal(f.detail().session.continuation?.trigger, 'restart')
  o.finish('done', 'once')
  finish()
  await f.done()
  assert.equal(f.detail().session.continuation?.state, 'completed')
  assert.equal(f.turns.length, 2)
})
test('A second abnormal exit never starts a third run', async (t) => {
  const f = await fixture(t)
  f.first.o.processExited!()
  f.first.finish('abrupt close')
  await until(() => f.turns.length === 2)
  const { o, finish } = f.turns[1]
  o.step('r', { name: 'Read', status: 'completed' })
  o.processExited?.()
  finish('abrupt close')
  await f.done()
  assert.equal(f.detail().session.continuation?.state, 'blocked')
  await f.restart()
  assert.equal(f.turns.length, 2)
})
test('A revoked ticket invalidates even a fresh approval on the restored turn', async (t) => {
  const f = await fixture(t)
  await f.restart()
  await until(() => f.turns.length === 2)
  let allowed = false
  f.turns[1].o.ask(
    'new',
    'Bash',
    { command: 'echo next' },
    (ok) => {
      allowed = ok
    },
    'next',
  )
  const request = f.detail().approvals[0].id
  f.store.logoutAll('admin')
  assert.throws(() => f.rt.request({ op: 'decide', id: f.id, request, allow: true }))
  await f.done()
  assert.equal(allowed, false)
  assert.equal(f.detail().session.continuation?.state, 'blocked')
})
test('OpenCode recovery asks about custom tools without overriding local denies', () => {
  const rule = { action: 'shell', resource: 'deploy', effect: 'deny' }
  const config = JSON.parse(
    privateOpenCodeConfig(
      [{ type: 'document', info: { permissions: [rule] } }],
      undefined,
      false,
      false,
      true,
    ),
  )
  assert.deepEqual(config.permissions[0], { action: '*', resource: '*', effect: 'ask' })
  assert.deepEqual(config.permissions.at(-1), rule)
})
for (const cause of [
  'approval',
  'question',
  'unknown',
  'denial',
  'revoked',
  'history',
  'manual',
  'edited',
  'background',
  'failed',
  'changed-cli',
  'lost-ack',
  'native-reply',
  'invalid-pid',
  'cli-config',
  'untracked-mcp',
  'no-budget',
  'model-error',
]) {
  test('No unsafe resume: ' + cause, async (t) => {
    const f = await fixture(t)
    const { o } = f.first
    if (cause === 'approval' || cause === 'denial' || cause === 'lost-ack') {
      o.ask('ask', 'Bash', { command: 'echo more' }, () => {}, 'command')
      if (cause !== 'approval')
        f.rt.request({
          op: 'decide',
          id: f.id,
          request: f.detail().approvals[0].id,
          allow: cause === 'lost-ack',
        })
    }
    if (cause === 'question') o.question?.('q', 'AskUserQuestion', [], () => {})
    if (cause === 'unknown') o.step('incomplete', { name: 'Bash', status: 'running' })
    if (cause === 'revoked') f.store.logoutAll('admin')
    if (cause === 'native-reply') f.control.extra = 'CLI already finished'
    if (cause === 'cli-config') writeFileSync(join(f.root, 'opencode.json'), '{}')
    if (cause === 'untracked-mcp') o.step('external', { name: 'mcp__test__change', status: 'completed' })
    if (cause === 'invalid-pid') o.processStarted?.(1)
    if (cause === 'history') f.control.nativeText = 'different'
    if (cause === 'manual') f.rt.request({ op: 'action', id: f.id, action: 'abort' })
    if (cause === 'model-error') {
      f.first.finish('upstream refused')
      await f.done()
    }
    if (cause === 'background') o.background?.(1)
    if (cause === 'changed-cli') f.control.file = 'different'
    if (cause === 'failed') o.step('failed', { name: 'Bash', status: 'failed' })
    if (cause === 'no-budget')
      f.store.ledger.configure('dev', { paused: true, tokens: 0, usd: 0, daily: 0, burst: 0 })
    if (cause === 'edited') {
      const path = join(f.root, 'receipt.txt')
      writeFileSync(path, 'before')
      o.step('editor', {
        name: 'Write',
        input: { file_path: path, content: 'before' },
        status: 'completed',
      })
      writeFileSync(path, 'after')
    }
    await f.restart()
    await f.done()
    assert.equal(f.turns.length, 1)
    assert.equal(f.detail().approvals.length, 0)
    assert.ok(!JSON.stringify(f.detail()).includes(hash(f.token)))
  })
}
