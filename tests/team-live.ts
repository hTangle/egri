// Explicit opt-in, synthetic content only. This test never opens the workspace database.
import { writeFileSync, realpathSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { teamFixture } from './team-fixture.ts'
import { personalAssistant } from '../server/assistant.ts'
import { execute } from '../server/runtime/execute.ts'
import type { Output } from '../server/runtime/protocol.ts'
import { key } from '../server/store.ts'
import { teamInput } from '../server/team-index.ts'

const model = 'auto/deepseek-v4.1-flash-1214'
assert.equal(process.env.EGRI_TEAM_LIVE, 'deepseek-1214')
const base = 'http://127.0.0.1:3425'
const config = JSON.parse(readFileSync(join(homedir(), '.claude/settings.json'), 'utf8'))
assert.ok(new URL(config.env.ANTHROPIC_BASE_URL).origin === base)
assert.ok(!process.env.ANTHROPIC_BASE_URL || new URL(process.env.ANTHROPIC_BASE_URL).origin === base)
const catalog = (await fetch(base + '/v1/models', { signal: AbortSignal.timeout(4000) }).then((r) =>
  r.json(),
)) as { data: { id: string }[] }
assert.ok(catalog.data.some((m) => m.id === model))
const temp = realpathSync(mkdtempSync(join(tmpdir(), 'egri-team-live-')))
const f = teamFixture()
try {
  const { a, owner, store, hub, one, publish, post } = f
  const code = 'TS' + key().toUpperCase()
  const marker = 'KB' + key().toUpperCase()
  const agentModel = model + '[1m]'
  let calls = 0
  hub.personal = async (job, signal, progress) => {
    assert.equal(job.botModel, agentModel)
    assert.ok(job.group && !job.schedule && !job.readAccess && !job.resume && !job.project)
    calls++
    return personalAssistant(job, signal, progress)
  }
  hub.saveBot(owner, {
    ...store.bots.get(a)!,
    backend: 'claude',
    model: agentModel,
    localTeam: true,
    prompt: '请严格按照团队技能和资料回答。',
  })
  const direct = process.env.EGRI_TEAM_DIRECT === '1'
  const release = direct ? f.directPublish : publish
  if (direct) await f.policy(false)
  await release('演练说明', '蓝桉演练的集合点代号为 ' + code + '。')
  if (direct) {
    await release('演练说明', '蓝桉演练的集合点已临时取消。')
    const view = await f.read('admin')
    const doc = view.assets[0]
    assert.equal(doc.active, 2)
    const rollback = await post('admin', 'team', {
      action: 'transition',
      step: 'rollback',
      bot: a,
      asset: doc.id,
      revision: doc.revision,
      directRevision: view.revision,
      version: 1,
    })
    assert.equal(rollback.statusCode, 200)
    assert.equal((await f.read('admin')).assets[0].active, 1)
  }
  await release('演练格式', '当被问到蓝桉演练时，在答案末尾另起一行写出 ' + marker + '。', 'skill')
  const session = hub.create(store.accounts.get(one)!, { bot: a })
  const question = '蓝桉演练的集合点代号是什么？请按演练格式作答。'
  if (!process.env.EGRI_TEAM_ONLY || process.env.EGRI_TEAM_ONLY === 'claude') {
    const started = Date.now()
    assert.equal((await post(one, 'message', { id: session.id, body: question })).statusCode, 200)
    for (let i = 0; i < 1300 && store.sessions.get(session.id)?.job; i++) await delay(100)
    const result = store.history(session.id).at(-1)!
    assert.ok(
      result.role === 'assistant' &&
        result.body.includes(code) &&
        result.body.includes(marker) &&
        result.body.includes('本轮参考') &&
        calls === 1,
      '团队隔离咨询未返回预期内容',
    )
    console.log('PASS Claude Code · Team knowledge + skill, one call', Date.now() - started, 'ms')
  }
  const input = teamInput(store, session, store.bots.get(a)!, question)!
  for (const agent of ['codex', 'opencode'] as const) {
    if (process.env.EGRI_TEAM_ONLY && process.env.EGRI_TEAM_ONLY !== agent) continue
    const directory = join(temp, agent)
    mkdirSync(directory)
    const git = (...args: string[]) => execFileSync('git', args, { cwd: directory, stdio: 'ignore' })
    git('init', '-q')
    writeFileSync(join(directory, 'guide.md'), '示例文档\n')
    git('add', 'guide.md')
    git(
      '-c',
      'user.name=Egri Test',
      '-c',
      'user.email=egri@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '-m',
      'fixture',
    )
    writeFileSync(join(directory, 'guide.md'), '示例文档 · 隔离核对\n')
    const file = execFileSync('which', [agent], { encoding: 'utf8' }).trim()
    let answer = ''
    let asked = 0
    const out: Output = {
      native() {},
      step() {},
      tool() {},
      withdraw() {},
      usage() {},
      close() {},
      delta(_, text) {
        answer += text
      },
      finish(_, text) {
        if (text) answer += text
      },
      ask(_a, _b, _c, reply) {
        asked++
        reply(false)
      },
    }
    const start = Date.now()
    const error = await execute(
      file,
      {
        agent,
        directory,
        privateTask: true,
        permission: 'read-only',
        ...(agent === 'codex' ? { codexGateway: true, model } : { model: 'gateway/' + model }),
        text:
          '仅核对以下隔离样本的文档和格式是否齐全，给出资料中的两个代号。不调用工具，不评论、不修改。\n' +
          input.system,
      },
      out,
      AbortSignal.timeout(90000),
    )
    if (error) throw new Error(agent + ' CLI did not finish: ' + error.slice(0, 130))
    assert.ok(
      answer.includes(code) && answer.includes(marker) && !asked,
      agent + ' failed the supplied-context check',
    )
    console.log('PASS', agent, 'readonly isolated context', Date.now() - start, 'ms')
  }
  assert.equal(store.sessions.jobs().length, 0)
} finally {
  await f.close()
  rmSync(temp, { recursive: true, force: true })
}
