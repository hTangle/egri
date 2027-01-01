import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { todoEnvironment } from '../server/runtime/native-options.ts'
import { openCodeTiming } from '../server/runtime/native-timeouts.ts'
import { nativeDefaults } from '../timeouts.ts'
import type { Prompt } from '../server/runtime/protocol.ts'
import { replyChecklist } from '../src/reply-checklist.ts'

test('Only explicit Markdown task items become reply checkboxes, never examples, quotes, URLs or prose', () => {
  assert.deepEqual(
    replyChecklist(
      [
        '> - [x] quoted',
        '',
        '~~~md',
        '- [x] example',
        '~~~',
        '',
        '- done',
        '- [X] **Review** [docs](https://example.org)',
        '- [ ] Run tests',
      ].join('\n'),
    ),
    [
      { content: 'Review docs', status: 'completed' },
      { content: 'Run tests', status: 'pending' },
    ],
  )
  assert.deepEqual(replyChecklist('- done\n- open'), [])
})

test('Opt in to native checklists per web process, without replacing explicit configuration or timeouts', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'egri-todo-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const file = join(home, 'opencode')
  const env = { HOME: home }
  const signal = new AbortController().signal
  const p: Prompt = { agent: 'claude', text: 'work', directory: home, enableTodoTools: true }
  const apply = (prompt: Prompt, e: NodeJS.ProcessEnv = env) => todoEnvironment(file, prompt, e, signal)
  assert.equal((await apply(p)).CLAUDE_CODE_ENABLE_TODO_TOOLS, '1')
  for (const override of [
    { privateTask: true },
    { deviceTask: true },
    { continuation: true },
    { manualCompact: true },
    { permission: 'read-only' },
    { enableTodoTools: undefined },
  ] as const)
    assert.equal(await apply({ ...p, ...override }), env)
  const off = { ...env, CLAUDE_CODE_ENABLE_TODO_TOOLS: '0' }
  assert.equal(await apply(p, off), off)
  mkdirSync(join(home, '.claude'))
  writeFileSync(join(home, '.claude/settings.json'), '{"env":{"CLAUDE_CODE_ENABLE_TODO_TOOLS":"0"}}')
  assert.equal(await apply(p), env)
  const op: Prompt = {
    ...p,
    agent: 'opencode',
    nativeTiming: { ...nativeDefaults, opencodeMcpMinutes: 31 },
  }
  writeFileSync(file, '#!/bin/sh\necho 1.3.3\n', { mode: 0o700 })
  assert.equal(await apply(op), env)
  writeFileSync(file, '#!/bin/sh\necho opencode v2.4.6\n')
  const next = await apply(op)
  assert.deepEqual(JSON.parse(openCodeTiming(op, next, next !== env).OPENCODE_CONFIG_CONTENT!), {
    experimental: { todo: true },
    mcp: { timeout: { execution: 1860000 } },
  })
  const inline = { ...env, OPENCODE_CONFIG_CONTENT: '{}' }
  assert.equal(await apply(op, inline), inline)
  const path = join(home, 'opencode.jsonc')
  const contents = '// project setting\n{"experimental":{"todo":false}}'
  writeFileSync(path, contents)
  assert.equal(await apply(op), env)
  assert.equal(readFileSync(path, 'utf8'), contents)
  assert.deepEqual(env, { HOME: home })
})
