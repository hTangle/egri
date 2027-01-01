import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, linkSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { safeContent, screenedPrompt } from '../server/assistant-content.ts'
import { withReadView } from '../server/assistant-view.ts'
import { guardedCall, securityContext } from '../server/assistant-security.ts'
import { personalAssistant } from '../server/assistant.ts'
import { Store, secret } from '../server/store.ts'
import { codeProject } from './code-project.ts'

// Generate a synthetic format recognized by the bundled detector, never a live key.
const sample = 'npm' + '_' + 'abcdeF012'.repeat(4)
test('offline scanning covers provider formats, assignments, nested JSON and normal code', async () => {
  assert.equal(await safeContent('export const total = a + b'), true)
  assert.equal(await safeContent(sample), false)
  assert.equal(await safeContent(JSON.stringify({ text: 'api_key = "fixture"' })), false)
  const current = { role: 'user', content: 'Next question' }
  const history = [
    { role: 'user', content: sample },
    { role: 'assistant', content: 'Public' },
  ]
  const json = JSON.stringify
  assert.equal(await screenedPrompt(json([...history, current])), json([history[1], current]))
  assert.equal(
    await screenedPrompt(json({ history, question: current.content })),
    json({ history: [history[1]], question: current.content }),
  )
  assert.equal(await screenedPrompt(json({ history, question: sample })), undefined)
  const result = await personalAssistant(
    { id: 'x', session: 's', agent: 'claude', prompt: sample },
    new AbortController().signal,
  )
  assert.match(result.error!, /凭据/)
  assert.ok(!JSON.stringify(result).includes(sample))
})

test('only regular, unignored, screened files enter the temporary view and cancellation cleans it', async (t) => {
  const p = codeProject()
  t.after(p.dispose)
  const entry = { root: p.directory, skill: false, variable: 'EGRI_PROJECT_1' }
  p.put('src/config.ts', sample)
  p.put('src/.env.local', 'fixture')
  p.put('src/key.pem', 'fixture')
  p.put('src/ordinary.txt', 'fixture')
  p.put('.gitignore', 'src/excluded.txt\n')
  p.put('src/excluded.txt', 'fixture')
  mkdirSync(join(p.directory, 'hidden'))
  p.put('hidden/.egri-private', '')
  p.put('hidden/example.ts', 'fixture')
  symlinkSync(join(p.directory, 'src/config.ts'), join(p.directory, 'alias.txt'))
  linkSync(join(p.directory, 'src/ordinary.txt'), join(p.directory, 'duplicate.txt'))
  const ctrl = new AbortController()
  let view = ''
  await assert.rejects(
    withReadView([entry], 'pwd', ctrl.signal, async ([dir]) => {
      view = dir
      assert.notEqual(dir, p.directory)
      assert.match(readFileSync(join(dir, p.path), 'utf8'), /WORKTREE/)
      for (const file of [
        '.git',
        '.env',
        'src/config.ts',
        'src/.env.local',
        'src/key.pem',
        'src/excluded.txt',
        'src/ordinary.txt',
        'hidden/example.ts',
        'alias.txt',
        'duplicate.txt',
      ])
        assert.equal(existsSync(join(dir, file)), false, file)
      ctrl.abort()
      ctrl.signal.throwIfAborted()
      return ''
    }),
    /abort/i,
  )
  assert.ok(view && !existsSync(view))
  p.put('.egri-private', '')
  await assert.rejects(
    withReadView([entry], 'pwd', new AbortController().signal, async () => 'unsafe'),
    /unavailable/,
  )
})

test('trusted scope, live revocation and output checks precede disclosure. Audit never stores payloads', async (t) => {
  const store = new Store(':memory:', secret())
  t.after(() => store.db.close())
  let valid = true
  const group = securityContext(store.db, 'group', 'fixture-user', 'fixture-room', () => valid)
  let invoked = 0
  const guard = (name: string, data: string, revoke = false) =>
    guardedCall(
      'owner',
      group,
      name,
      'fixture-resource',
      () => {},
      async () => {
        invoked++
        valid = !revoke
        return { behavior: 'allow', updatedInput: { args: data } }
      },
    )
  for (const tool of [
    'egri_memory',
    'egri_privacy',
    'egri_task',
    'readonly_bash',
    'egri_dispatch',
    'egri_schedule',
    'environment_status',
    'fixture-unknown',
  ])
    assert.equal((await guard(tool, 'blocked')).behavior, 'deny')
  assert.equal(invoked, 0)
  assert.equal((await guard('egri_reply', 'ok')).behavior, 'allow')
  assert.equal((await guard('skill', sample)).behavior, 'deny')
  assert.equal((await guard('skill', 'ok', true)).behavior, 'deny')
  assert.equal((await guard('skill', 'ok')).behavior, 'deny')
  assert.equal(invoked, 3)
  const rows = store.db.prepare('SELECT * FROM assistant_audit ORDER BY seq DESC').all()
  assert.deepEqual(
    rows.slice(0, 4).map((r) => r.decision),
    ['revoked', 'revoked', 'sensitive', 'allowed'],
  )
  assert.doesNotMatch(JSON.stringify(rows), /fixture-|abcdeF012/)
})
