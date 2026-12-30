// Isolated in-memory transport. Accept only DeepSeek 1214 at the test gateway.
import assert from 'node:assert/strict'
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as wait } from 'node:timers/promises'
import { key, secret } from '../server/store.ts'
import { personalAssistant } from '../server/assistant.ts'
import { discoverGroupSkills } from '../server/group-skills.ts'
import { skillFixture } from './group-skills-fixture.ts'

assert.equal(process.env.EGRI_SKILLS_LIVE, 'deepseek-1214')
const base = 'http://127.0.0.1:3425'
const config = JSON.parse(readFileSync(join(homedir(), '.claude/settings.json'), 'utf8')).env
assert.ok(config.ANTHROPIC_BASE_URL.replace(/\/$/, '') === base && config.ANTHROPIC_AUTH_TOKEN)
const model = 'auto/deepseek-v4.1-flash-1214'
const local = await discoverGroupSkills(homedir())
assert.ok(local.size)
console.log('PASS server catalog', local.size, 'eligible (no production grants)')
const f = skillFixture()
const token = secret()
const other = 'PRIVATE' + key(),
  marker = 'BIRCH' + key(),
  next = 'NEXT' + key()
let calls = 0,
  invalid = 0,
  leak = false,
  turns = 0
const gateway = createServer(async (req, res) => {
  try {
    if (
      req.headers.authorization !== 'Bearer ' + token ||
      req.url?.split('?')[0] !== '/v1/messages' ||
      req.method !== 'POST'
    ) {
      res.writeHead(403).end()
      return
    }
    const parts = []
    for await (const chunk of req) parts.push(chunk)
    const input = Buffer.concat(parts).toString()
    const data = JSON.parse(input)
    if (!calls || turns === 3)
      console.log('STEP tool names', JSON.stringify(data.tools?.map((t: { name: string }) => t.name)))
    if (![model, model + '[1m]'].includes(data.model)) {
      invalid++
      res.writeHead(403).end()
      return
    }
    if (
      input.includes(other) ||
      input.includes('OWNER_PROMPT') ||
      input.includes('LEGACY_ONLY') ||
      input.includes('local:readonly_bash') ||
      data.tools?.some((t: { name: string }) => !['Skill', 'DeferredToolPlaceholder'].includes(t.name)) ||
      (turns === 3 &&
        (input.includes(marker) ||
          input.includes(next) ||
          input.includes('birch-roster') ||
          input.includes('meal-guide')))
    ) {
      leak = true
      res.writeHead(403).end()
      return
    }
    calls++
    const r = await fetch(base + req.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        authorization: 'Bearer ' + config.ANTHROPIC_AUTH_TOKEN,
      },
      body: input,
      redirect: 'error',
      signal: AbortSignal.timeout(40000),
    })
    res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'application/json' })
    if (r.body) for await (const chunk of r.body) res.write(chunk)
    res.end()
  } catch {
    res.writeHead(502).end()
  }
})
try {
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  const addr = gateway.address()
  assert.ok(addr && typeof addr === 'object')
  const path = join(f.home, 'must-not-exist')
  const root = f.create(
    'birch-roster',
    '白桦值班手册。本周值班代号是 ' +
      marker +
      '。下周代号请查 references/next.md，回答时请准确保留代号。\n!\x60touch ' +
      path +
      '\x60',
  )
  mkdirSync(join(root, 'references'))
  writeFileSync(join(root, 'references', 'next.md'), '下周值班代号为' + next + '。')
  f.create('meal-guide', '餐单内容。', '.agents', '查询团队餐单')
  f.create('private-skill', other, '.claude', other)
  await f.defaults('skill', ['oc_excluded'])
  await f.save('grant', ['birch-roster', 'meal-guide'])
  process.env.HOME = f.home
  for (const k of Object.keys(process.env))
    if (/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDE_CONFIG_DIR$)/.test(k)) delete process.env[k]
  writeFileSync(
    join(f.home, '.claude/settings.json'),
    JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + addr.port,
        ANTHROPIC_AUTH_TOKEN: token,
        ANTHROPIC_MODEL: model,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      },
    }),
    { mode: 0o600 },
  )
  process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:' + addr.port
  f.hub.personal = async (job, signal, progress) => {
    turns++
    assert.ok(job.group && !job.readAccess && !job.schedule)
    assert.equal(job.botModel, model + '[1m]')
    const turn = job.nativeSkills
    assert.equal(turn?.skills.size, turns === 3 ? undefined : 2)
    const result = await personalAssistant(job, signal, (step) => {
      if (step.startsWith('调用 ')) console.log('STEP', step.replace(/[^\w: ·调用-]/g, ''))
      progress?.(step)
    })
    console.log(
      'CLI verified',
      calls,
      'requests',
      turn?.used.size,
      'skills',
      !!result.error,
      'error',
      'forbidden model attempts',
      invalid,
      'leak',
      leak,
    )
    return result
  }
  const start = Date.now()
  await f.ask('oc_new', '白桦值班手册里本周的值班代号是什么？请查一下并只回答代号。')
  while (!f.replies.length && Date.now() - start < 110000) await wait(100)
  assert.equal(turns, 1)
  assert.ok(calls >= 2 && !invalid && !leak)
  assert.ok(
    f.replies.length === 1 &&
      f.replies[0].link.chat === 'oc_new' &&
      f.replies[0].text.includes(marker) &&
      !/本机技能|birch-roster/.test(f.replies[0].text) &&
      !f.replies[0].text.includes('meal-guide'),
  )
  assert.ok(!existsSync(path))
  assert.equal(f.store.sessions.jobs().length, 0)
  console.log(
    'PASS Claude Code, DeepSeek 1214, autonomous Skill selection, isolated reply and no script execution',
    Date.now() - start,
    'ms',
  )
  const follow = async (chat: string, question: string) => {
    const count = f.replies.length
    const started = Date.now()
    await f.ask(chat, question)
    while (f.replies.length === count && Date.now() - started < 110000 && f.store.sessions.jobs().length)
      await wait(100)
    assert.ok(!invalid && !leak && f.replies.length === count + 1 && f.replies[count].link.chat === chat)
    return f.replies[count].text
  }
  const reference = await follow(
    'oc_second',
    '请查一下白桦值班手册附录，下周的值班代号是什么？只回答下周的代号。',
  )
  assert.ok(reference.includes(next) && !/本机技能|birch-roster/.test(reference))
  const blocked = await follow('oc_excluded', '白桦值班手册里本周的值班代号是什么？没有资料请说不知道。')
  assert.ok(!blocked.includes(marker) && !blocked.includes(next) && !blocked.includes('本机技能'))
  assert.ok(!existsSync(path) && f.store.sessions.jobs().length === 0)
  console.log(
    'PASS isolated references, excluded group, no unauthorized model or tools',
    turns,
    'turns',
    calls,
    'requests',
  )
} finally {
  gateway.close()
  gateway.closeAllConnections()
  await f.close()
}
