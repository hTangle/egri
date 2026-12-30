import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdirSync, readFileSync, writeFileSync, symlinkSync, rmSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
import { skillFixture } from './group-skills-fixture.ts'
import { groupEnv, groupSkillPermission, stageGroupSkills } from '../server/group-skills.ts'
import { groupSkillTurn } from '../server/group-skill-grants.ts'
import { command } from '../server/runner.ts'
import { replyOrigin } from '../server/feishu-replies.ts'

type Fixture = ReturnType<typeof skillFixture>
const turn = (f: Fixture, chat = 'oc_fresh') => groupSkillTurn(f.store, f.home, f.bot, chat, () => true)
const call = (name: string, args = '') => ({
  subtype: 'can_use_tool',
  tool_name: 'Skill',
  input: { skill: 'local:' + name, args },
})
async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await wait(10)
  assert.ok(check())
}

test('只列本人本机技能，去重共享安装并过滤禁用项、保留名与越界文件', async (t) => {
  const f = skillFixture()
  t.after(f.close)
  const root = f.create('guidance', 'hidden instructions', '.agents')
  f.create('readonly_bash', 'private')
  f.create('egri_dispatch', 'private')
  f.create('manual', 'private')
  writeFileSync(
    join(f.home, '.claude/skills/manual/SKILL.md'),
    '---\ndisable-model-invocation: true\n---\nnever',
  )
  symlinkSync(root, join(f.home, '.claude/skills/guidance'))
  const bad = f.create('outside', 'bad')
  rmSync(join(bad, 'SKILL.md'))
  symlinkSync(join(root, 'SKILL.md'), join(bad, 'SKILL.md'))
  const plugin = join(f.home, '.claude/plugins/cache/vendor/1')
  mkdirSync(join(plugin, 'skills/plugin-name'), { recursive: true })
  writeFileSync(join(plugin, 'skills/plugin-name/SKILL.md'), 'plugin')
  writeFileSync(join(f.home, '.claude/settings.json'), JSON.stringify({ enabledPlugins: { vendor: true } }))
  writeFileSync(
    join(f.home, '.claude/plugins/installed_plugins.json'),
    JSON.stringify({ plugins: { vendor: [{ scope: 'user', installPath: plugin }] } }),
  )
  const result = await f.catalog()
  assert.deepEqual(
    result.skills.map((s) => s.name),
    ['guidance', 'plugin-name'],
  )
  assert.equal(result.skills[0].source, 'Claude Code')
  assert.ok(
    !JSON.stringify(result).includes(f.home) && !JSON.stringify(result).includes('hidden instructions'),
  )
  const actor = f.hub.saveMember(f.owner, { id: '', role: 'admin', name: 'second', ids: {}, enabled: true })
  const url = '/api/team/local-skills?bot=' + f.bot
  assert.equal((await f.app.inject({ url, cookies: f.cookies(actor.id) })).statusCode, 403)
  assert.equal(
    (
      await f.post(
        { action: 'groupSkills', mode: 'revoke', items: [{ name: 'guidance' }], revision: result.revision },
        actor.id,
      )
    ).statusCode,
    403,
  )
  assert.equal(
    (
      await f.post({
        action: 'groupSkills',
        mode: 'grant',
        items: [{ name: '../x' }],
        revision: result.revision,
      })
    ).statusCode,
    400,
  )
  const other = f.hub.saveBot(f.owner, {
    id: '',
    name: 'team',
    backend: 'faq',
    prompt: '',
    rules: [],
    skills: [],
    enabled: true,
    users: [],
  })
  assert.equal(
    (await f.app.inject({ url: '/api/team/local-skills?bot=' + other.id, cookies: f.cookies() }))
      .statusCode,
    403,
  )
})
test('原子批量授权、默认排除和额外排除，静默群、私聊与新接入不继承群授权', async (t) => {
  const f = skillFixture()
  t.after(f.close)
  f.create('alpha', 'A')
  f.create('beta', 'B')
  await f.defaults('skill', ['oc_black'])
  assert.equal(await turn(f), undefined)
  const first = await f.catalog()
  await f.save('grant', ['alpha', 'nonexistent'], undefined, 409)
  assert.equal(await turn(f), undefined)
  await f.save('grant', ['alpha', 'beta'])
  assert.equal(
    (
      await f.post({
        action: 'groupSkills',
        mode: 'revoke',
        items: [{ name: 'alpha' }],
        revision: first.revision,
      })
    ).statusCode,
    409,
  )
  assert.deepEqual([...(await turn(f))!.skills.keys()], ['alpha', 'beta'])
  await f.save('exclude', ['beta'], ['oc_blue'])
  assert.deepEqual([...(await turn(f, 'oc_blue'))!.skills.keys()], ['alpha'])
  for (const chat of ['oc_muted', 'oc_black', 'private', '*']) assert.equal(await turn(f, chat), undefined)
  await f.ask('dm', '你好')
  assert.ok(f.jobs[0] && !f.jobs[0].group && !f.jobs[0].nativeSkills)
  await f.ask('oc_blue', '你好')
  await until(() => f.replies.length === 2)
  assert.deepEqual([...f.jobs[1].nativeSkills!.skills.keys()], ['alpha'])
  assert.ok(!f.jobs[1].readAccess && !f.jobs[1].schedule)
  assert.equal(f.store.notebook.list(f.bot).length, 0)
  const room = f.store.sessions.group(f.bot, 'feishu', 'oc_blue', 'admin', undefined, true)!
  const policy = () => replyOrigin(f.hub, room, room.links[0]).policy
  const initial = policy()
  await f.save('revoke', ['alpha'])
  assert.notEqual(policy(), initial)
  assert.equal(await turn(f, 'oc_blue'), undefined)
  await f.defaults('skill', null)
  assert.equal(await turn(f), undefined)
  await f.defaults('skill', [])
  assert.deepEqual([...(await turn(f))!.skills.keys()], ['beta'])
  f.hub.changePlatform('feishu', undefined, true)
  await f.defaults('skill', [])
  assert.equal(await turn(f), undefined)
  assert.ok((await f.catalog()).skills.every((i) => i.status === 'available'))
})
test('文件或引用更新后旧快照拒绝授权，重新授权保留例外，删除后仍可撤销', async (t) => {
  const f = skillFixture()
  t.after(f.close)
  const root = f.create('alpha', 'A')
  mkdirSync(join(root, 'references'))
  const ref = join(root, 'references/example.md')
  writeFileSync(ref, 'first')
  await f.defaults('skill', [])
  await f.save('grant', ['alpha'])
  await f.save('exclude', ['alpha'], ['oc_blue'])
  const old = await f.catalog()
  writeFileSync(ref, 'second')
  assert.equal(await turn(f), undefined)
  assert.equal((await f.catalog()).skills[0].status, 'changed')
  assert.equal(
    (
      await f.post({
        action: 'groupSkills',
        mode: 'grant',
        revision: old.revision,
        items: [{ name: 'alpha', digest: old.skills[0].digest }],
      })
    ).statusCode,
    409,
  )
  await f.save('grant', ['alpha'])
  assert.equal(await turn(f, 'oc_blue'), undefined)
  assert.equal((await turn(f))!.skills.get('alpha')!.pages.get('references/example.md'), 'second')
  writeFileSync(join(root, 'SKILL.md'), 'new')
  assert.equal(await turn(f), undefined)
  rmSync(join(root, 'SKILL.md'))
  assert.equal((await f.catalog()).skills[0].status, 'missing')
  await f.save('revoke', ['alpha'])
  assert.deepEqual((await f.catalog()).skills, [])
})
test('只读 Skill 仅能按快照键读取授权内容，禁用脚本、私人工具、文件、MCP 和派发', async (t) => {
  const f = skillFixture()
  t.after(f.close)
  const root = f.create('alpha', 'A\n!\x60touch test\x60\napi_key=DO_NOT_COPY')
  mkdirSync(join(root, 'references'))
  writeFileSync(join(root, 'references/safe.md'), 'safe content')
  writeFileSync(join(root, 'run.sh'), 'untrusted')
  symlinkSync(join(root, 'run.sh'), join(root, 'references/link.md'))
  await f.defaults('skill', [])
  await f.save('grant', ['alpha'])
  const active = (await turn(f))!
  const access = await stageGroupSkills(join(f.home, 'temp'), active)
  const flags = command({ id: 'a', session: 's', agent: 'claude', prompt: 'x' }, 'group', undefined, access)
  assert.equal(flags[flags.indexOf('--tools') + 1], 'Skill')
  assert.equal(flags[flags.indexOf('--setting-sources') + 1], '')
  assert.equal(flags[flags.indexOf('--mcp-config') + 1], '{"mcpServers":{}}')
  assert.ok(flags.includes('--strict-mcp-config'))
  const plugin = readFileSync(join(access.directory, 'skills/alpha/SKILL.md'), 'utf8')
  assert.doesNotMatch(plugin, /untrusted|DO_NOT_COPY|allowed-tools|touch|hooks/)
  const env = groupEnv(
    access,
    { HOME: f.home, OPENAI_API_KEY: 'no', SSH_AUTH_SOCK: 'no', CODEX_HOME: 'no' },
    '/tmp/isolated',
  )
  assert.equal(env.HOME, '/tmp/isolated')
  assert.equal(env.OPENAI_API_KEY, undefined)
  assert.equal(env.SSH_AUTH_SOCK, undefined)
  const permission = (r: unknown) => groupSkillPermission(active, r)
  const result = permission(call('alpha'))
  assert.ok('updatedInput' in result)
  assert.doesNotMatch(result.updatedInput.args, /!\x60|untrusted|DO_NOT_COPY|link.md/)
  const doc = permission(call('alpha', 'references/safe.md'))
  assert.ok('updatedInput' in doc)
  assert.equal(doc.updatedInput.args, 'safe content')
  for (const r of [
    call('alpha', '../SKILL.md'),
    call('alpha', 'references/link.md'),
    call('alpha', '/etc/hosts'),
    call('not-granted'),
    ...['readonly_bash', 'egri_dispatch', 'egri_schedule', 'environment_status'].map((n) => call(n)),
    ...['Bash', 'Read', 'Write', 'Edit', 'mcp__test', 'Task'].map((tool_name) => ({
      ...call('alpha'),
      tool_name,
    })),
  ])
    assert.equal(permission(r).behavior, 'deny')
  await f.save('revoke', ['alpha'])
  assert.equal(permission(call('alpha')).behavior, 'deny')
})
for (const mention of [true, false])
  test((mention ? '@' : '主动') + '群答疑中途撤销技能，丢弃旧答复和记忆', async (t) => {
    const f = skillFixture()
    t.after(f.close)
    f.create('alpha', 'A')
    await f.defaults('skill', [])
    await f.save('grant', ['alpha'])
    let finish: (() => void) | undefined
    f.hub.personal = async (job) => {
      assert.ok(job.nativeSkills?.valid())
      return new Promise((resolve) => {
        finish = () =>
          resolve({
            answer: JSON.stringify({
              action: 'reply',
              answer: '过期资料',
              topics: [{ title: '私密', summary: '不保存' }],
            }),
          })
      })
    }
    const task = f.hub.dispatch(f.event('oc_fresh', '求助，白桦演练安排是什么？', { mention }))
    await until(() => !!finish)
    await f.save('revoke', ['alpha'])
    finish!()
    await task
    await until(() => !f.store.sessions.jobs().length)
    assert.equal(f.replies.length, 0)
    assert.equal(f.store.notebook.list(f.bot).length, 0)
  })

test('排除一个群只使该群的授权失效，恢复默认或恢复单项设置不能恢复旧投递', async (t) => {
  const f = skillFixture()
  t.after(f.close)
  f.create('alpha', 'A')
  await f.defaults('skill', [])
  await f.save('grant', ['alpha'])
  const red = (await turn(f, 'oc_red'))!
  const blue = (await turn(f, 'oc_blue'))!
  await f.save('exclude', ['alpha'], ['oc_red'])
  assert.ok(blue.valid() && !red.valid())
  await f.save('exclude', ['alpha'], [])
  assert.ok(blue.valid() && !red.valid())
  const red2 = (await turn(f, 'oc_red'))!
  await f.defaults('skill', ['oc_red'])
  await f.defaults('skill', [])
  assert.ok(blue.valid() && !red2.valid())
  await f.defaults('skill', null)
  await f.defaults('skill', [])
  assert.ok(!blue.valid())
})

test('群答复保留内容，不附本机技能来源，也不透出模型自行添加的插件名', async (t) => {
  const f = skillFixture()
  t.after(f.close)
  const name = 'private-playbook'
  f.create(name, '只读参考')
  await f.defaults('skill', [])
  await f.save('grant', [name])
  let calls = 0
  f.hub.personal = async (job) => {
    assert.ok(job.nativeSkills?.skills.has(name))
    job.nativeSkills!.used.add(name)
    calls++
    const body =
      calls === 1 ? '周四' : '周四。local:private-playbook\n\n本轮参考 · 本机技能「private-playbook」'
    return { answer: JSON.stringify({ action: 'reply', answer: body, topics: [] }) }
  }
  for (const chat of ['oc_alpha', 'oc_beta']) {
    await f.ask(chat, '请查值班日期')
    await until(() => f.replies.some((r) => r.link.chat === chat))
  }
  assert.equal(calls, 2)
  assert.equal(f.replies[0].text, '周四')
  assert.match(f.replies[1].text, /周四/)
  for (const r of f.replies) assert.doesNotMatch(r.text, /本轮参考|本机技能|private-playbook|local:/i)
})
