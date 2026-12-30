// Explicit opt-in. All platform events and deliveries are synthetic in-memory records.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { key } from '../server/store.ts'
import { personalAssistant } from '../server/assistant.ts'
import { personalFixture } from './personal-assets-fixture.ts'

assert.equal(process.env.EGRI_ASSETS_LIVE, 'deepseek-1214')
const base = 'http://127.0.0.1:3425'
const model = 'auto/deepseek-v4.1-flash-1214'
const config = JSON.parse(readFileSync(join(homedir(), '.claude/settings.json'), 'utf8'))
assert.ok(new URL(config.env.ANTHROPIC_BASE_URL).origin === base)
assert.ok(!process.env.ANTHROPIC_BASE_URL || new URL(process.env.ANTHROPIC_BASE_URL).origin === base)
const catalog = (await fetch(base + '/v1/models', { signal: AbortSignal.timeout(4000) }).then((r) =>
  r.json(),
)) as { data: { id: string }[] }
assert.ok(catalog.data.some((m) => m.id === model))
const f = personalFixture()
try {
  const { hub, write, change, replies, ask, store, defaults } = f
  const owner = ['DM' + key(), 'A' + key()]
  const room = ['GR' + key(), 'B' + key()]
  const exception = ['EX' + key(), 'C' + key()]
  const markers = [owner, room, exception]
  const group = 'oc_new'
  const excluded = 'oc_blue'
  await write('本人手册', '白桦演练的集合代号是 ' + owner[0], 'knowledge', true, [])
  await write('本人手册', '白桦演练已取消', 'knowledge', true, [])
  await change('本人手册', 'rollback', 1)
  await write('本人格式', '在回答白桦演练时，末尾附上 ' + owner[1], 'skill', true, [])
  await defaults('knowledge', [excluded])
  await defaults('skill', [])
  await write('群手册', '白桦演练的集合代号是 ' + room[0], 'knowledge', false, { groupMode: 'default' })
  await write('群格式', '在回答白桦演练时，末尾附上 ' + room[1], 'skill', false, {
    groupMode: 'default',
    excludedGroups: [excluded],
  })
  await write('独立手册', '白桦演练的集合代号是 ' + exception[0], 'knowledge', false, [excluded])
  await write('独立格式', '在回答白桦演练时，末尾附上 ' + exception[1], 'skill', false, [excluded])
  const verify = (text: string, index: number) => {
    for (const [i, pair] of markers.entries())
      for (const mark of pair) assert.equal(text.includes(mark), i === index)
  }
  let calls = 0
  hub.personal = async (job, signal, progress) => {
    calls++
    assert.equal(job.botModel, model + '[1m]')
    assert.ok(!job.schedule && !job.readAccess && !job.resume && !job.project)
    const context = JSON.stringify([job.prompt, job.system])
    verify(context, calls - 1)
    assert.ok(!context.includes('已取消'))
    if (job.group) assert.doesNotMatch(context, /LEGACY_ONLY|OWNER_PROMPT/)
    return personalAssistant(job, signal, progress)
  }
  for (const [i, chat] of ['dm', group, excluded].entries()) {
    const start = Date.now()
    await ask(chat, '白桦演练的集合代号是什么？请按本轮可用的格式技能给出代号及末尾标记。')
    while (replies.length <= i && Date.now() - start < 125000 && store.sessions.jobs().length)
      await wait(100)
    const reply = replies[i]
    assert.ok(reply?.link.chat === chat && calls === i + 1)
    verify(reply.text, i)
    assert.ok(reply.text.includes('本轮参考'))
    console.log(
      'PASS',
      ['isolated private', 'new enabled room', 'excluded room with independent materials'][i],
      'Claude Code / DeepSeek 1214',
      Date.now() - start,
      'ms',
    )
  }
  assert.equal(store.sessions.jobs().length, 0)
} finally {
  await f.close()
}
