import './fixtures/test-plugins.ts'
import { projectToolNames } from '../server/project-tools.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { assistantReads, readInstructionsFor } from '../server/assistant-reads.ts'
import { assistantEnv, stageSkills } from '../server/assistant-skills.ts'
import { installActions, skillPermission } from '../server/assistant-skill-control.ts'
import { command } from '../server/runner.ts'

const call = (name: string, args = '') => ({
  subtype: 'can_use_tool',
  tool_name: 'Skill',
  input: { skill: 'local:' + name, args },
})

test('终端和 Claude 指向不同提供方时，不混用其地址和认证信息', () => {
  const user = { ANTHROPIC_BASE_URL: 'https://one.example', ANTHROPIC_AUTH_TOKEN: 'one' }
  const shell = { PATH: '/bin', ANTHROPIC_BASE_URL: 'https://two.example', ANTHROPIC_API_KEY: 'two' }
  assert.deepEqual(assistantEnv(user, shell), { ...user, PATH: '/bin' })
  assert.deepEqual(assistantEnv({ ANTHROPIC_API_KEY: 'one' }, shell), {
    PATH: '/bin',
    ANTHROPIC_API_KEY: 'one',
  })
  assert.deepEqual(assistantEnv({}, shell), shell)
  assert.equal(shell.ANTHROPIC_BASE_URL, 'https://two.example')
})

test('只发布用户技能，剥离钩子、授权和动态命令，不导入项目、禁用技能或 MCP', async (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'egri-skills-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const cwd = join(home, 'work')
  const skill = (path: string, body: string) => {
    mkdirSync(join(home, path), { recursive: true })
    writeFileSync(join(home, path, 'SKILL.md'), body)
  }
  skill(
    '.claude/skills/report',
    '---\ndescription: Look up a report\nallowed-tools: Bash,Write\nhooks: {}\n---\nUse ${CLAUDE_SKILL_DIR}\n!`echo no`\n```!\nno\n```',
  )
  skill('.agents/skills/report', 'other')
  skill('.codex/skills/manual', '---\ndisable-model-invocation: true\n---\nprivate')
  skill('.claude/skills/readonly_bash', 'replace')
  skill('work/.claude/skills/project', 'wrong')
  writeFileSync(
    join(home, '.claude/settings.json'),
    JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'test-auth', OTHER: 'do-not-copy' } }),
  )
  writeFileSync(
    join(home, '.claude.json'),
    JSON.stringify({ mcpServers: { fake: { command: 'unexpected' } } }),
  )
  const skills = await stageSkills(cwd, home)
  assert.deepEqual([...skills.names], ['report'])
  assert.deepEqual(skills.env, { ANTHROPIC_AUTH_TOKEN: 'test-auth' })
  const body = readFileSync(join(skills.directory, 'skills/report/SKILL.md'), 'utf8')
  assert.doesNotMatch(body, /allowed-tools|hooks|!`|```!|other|test-auth/)
  assert.ok(!body.includes(home))
  assert.ok(body.includes('Use $EGRI_SKILL_1'))
  let valid = true
  const reads = assistantReads(
    { valid: () => valid, roots: [], question: '查询' },
    new AbortController().signal,
    cwd,
    skills,
  )
  const flags = command(
    { agent: 'claude', prompt: '查询', id: 'id', session: 'session' },
    'personal',
    undefined,
    reads,
  )
  assert.equal(flags[flags.indexOf('--tools') + 1], 'Skill')
  assert.equal(flags[flags.indexOf('--permission-prompt-tool') + 1], 'stdio')
  assert.equal(flags[flags.indexOf('--mcp-config') + 1], '{"mcpServers":{}}')
  assert.doesNotMatch(flags.join(' '), /mcp__|test-auth|unexpected/)
  const actions = await installActions(reads)
  assert.deepEqual(
    actions.map((a) => a.schema.name),
    ['readonly_bash'],
  )
  const grant = (r: unknown) => skillPermission(reads, actions, r)
  assert.equal((await grant(call('report'))).behavior, 'allow')
  for (const r of [
    call('manual'),
    call('project'),
    call('egri_schedule'),
    call('environment_status'),
    call('../test'),
    { ...call('report'), tool_name: 'Bash' },
    { ...call('report'), tool_name: 'mcp__test' },
    { ...call('report'), subtype: 'mcp_message' },
  ])
    assert.equal((await grant(r)).behavior, 'deny')
  valid = false
  assert.equal((await grant(call('report'))).behavior, 'deny')
})
test('技能脚本会读取原目录，拒绝写入，定时任务仅通过已授权的本轮技能执行', async (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'egri-local-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, 'installed')
  mkdirSync(root)
  mkdirSync(join(home, '.claude/skills'), { recursive: true })
  symlinkSync(root, join(home, '.claude/skills/test-skill'))
  writeFileSync(join(root, 'SKILL.md'), '演练查询')
  writeFileSync(join(root, 'example.sh'), 'echo READ_OK')
  const skills = await stageSkills(join(home, 'work'), home)
  const reads = assistantReads(
    { valid: () => true, roots: [], question: '查询' },
    new AbortController().signal,
    home,
    skills,
  )
  let scheduleCalls = 0
  const actions = await installActions(reads, {
    call: (args) => {
      scheduleCalls++
      return { text: JSON.stringify(args) }
    },
    receipt: () => undefined,
  })
  const grant = async (r: unknown) => {
    const reply = await skillPermission(reads, actions, r)
    assert.ok('updatedInput' in reply)
    return reply.updatedInput.args
  }
  const catalog = readFileSync(join(skills.directory, 'skills/egri_schedule/SKILL.md'), 'utf8')
  assert.doesNotMatch(catalog, /"properties"|\$schema/)
  assert.match(catalog, /help/)
  const details = await grant(call('egri_schedule', 'help'))
  assert.match(details, /"properties"/)
  assert.match(details, /"extraTimes"/)
  assert.equal(scheduleCalls, 0)
  assert.equal(await grant(call('egri_schedule', '{"action":"list"}')), '{"action":"list"}')
  assert.equal(scheduleCalls, 1)
  if (
    process.platform === 'darwin' ||
    (process.platform === 'linux' &&
      ['/usr/bin/bwrap', '/usr/local/bin/bwrap', join(homedir(), '.local/bin/bwrap')].some(existsSync))
  ) {
    assert.equal((await grant(call('readonly_bash', 'bash ' + root + '/example.sh'))).trim(), 'READ_OK')
    await grant(call('readonly_bash', 'echo WRITE > ' + root + '/bad'))
    assert.equal(existsSync(join(root, 'bad')), false)
  }
})

test('配置的查询长度贯穿工具与 CLI 回包，旧的短时限不会终止查询', async (t) => {
  if (
    process.platform !== 'darwin' &&
    !['/usr/bin/bwrap', '/usr/local/bin/bwrap', join(homedir(), '.local/bin/bwrap')].some(existsSync)
  )
    return t.skip('缺少沙箱')
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'egri-limits-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'data'), 'x'.repeat(25500) + 'END')
  const skills = { directory: root, names: new Set<string>(), roots: [], env: {} }
  const run = async (toolChars: number, command: string) => {
    const spec = assistantReads(
      {
        question: '查询',
        roots: [root],
        valid: () => true,
        limits: { bashSeconds: 1, toolChars, historyChars: 0, historyMessages: 1 },
      },
      AbortSignal.timeout(5000),
      root,
      skills,
    )
    const result = await skillPermission(spec, spec.tools, call('readonly_bash', command))
    assert.ok('updatedInput' in result)
    return result.updatedInput.args
  }
  const clipped = await run(1000, 'cat data')
  assert.ok(clipped.length <= 1000)
  assert.match(clipped, /分段摘录/)
  assert.match(clipped, /END$/)
  writeFileSync(join(root, 'big'), 'a'.repeat(81000) + 'BEYOND-64K')
  const finalPage = await run(
    1000,
    JSON.stringify({ command: 'cat big', view: { size: 300, pages: [-1] } }),
  )
  assert.match(finalPage, /第 271 页/)
  assert.match(finalPage, /BEYOND-64K/)
  assert.ok(finalPage.length <= 1000)
  writeFileSync(join(root, 'big'), 'b'.repeat(513000))
  assert.match(
    await run(1000, JSON.stringify({ command: 'cat big', view: { match: 'unused' } })),
    /查询结果过长/,
  )
  assert.match(await run(30000, 'sleep 1.2; echo done'), /done/)
  assert.match(await run(30000, 'cat data'), /END$/)
})

test('分项关闭工具时不发布技能、目录或被禁用的调用入口', async (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'egri-tools-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const skill = join(home, '.claude/skills/report')
  mkdirSync(skill, { recursive: true })
  writeFileSync(join(skill, 'SKILL.md'), '用于总结')
  const env = join(home, '.claude/skills/example-env-query')
  mkdirSync(join(env, 'scripts'), { recursive: true })
  writeFileSync(join(env, 'SKILL.md'), '仅测试')
  writeFileSync(join(env, 'scripts/lookup.sh'), 'exit 1')
  const onlySkill = { bash: false, skills: true, environment: false, dispatch: false, schedules: false }
  const cached = await stageSkills(join(home, 'initial'), home)
  let valid = true
  const request = { question: '查询', roots: [], valid: () => valid }
  const initial = assistantReads(request, new AbortController().signal, home, cached)
  assert.equal((await skillPermission(initial, [], call('report'))).behavior, 'allow')
  valid = false
  assert.equal((await skillPermission(initial, [], call('report'))).behavior, 'deny')
  valid = true
  const narrowed = assistantReads(
    { ...request, permissions: { ...onlySkill, skills: false, bash: true } },
    new AbortController().signal,
    home,
    cached,
  )
  assert.equal((await skillPermission(narrowed, [], call('report'))).behavior, 'deny')
  assert.deepEqual(narrowed.skills.roots, [])
  assert.equal(narrowed.skills.environmentSkill, undefined)
  for (const mode of ['skills', 'bash', 'environment'] as const) {
    const permissions = { ...onlySkill, skills: false, [mode]: true }
    const dir = join(home, mode)
    const staged = await stageSkills(dir, home, false, permissions)
    const access = {
      permissions,
      question: 'env_id=00112233445566778899aabb',
      roots: [home],
      valid: () => true,
      dispatch: {
        schema: { name: 'egri_dispatch', description: '', inputSchema: {} },
        call: async () => assert.fail(),
      },
    }
    const reads = assistantReads(access, new AbortController().signal, dir, staged)
    const actions = await installActions(reads)
    assert.deepEqual(
      actions.map((a) => a.schema.name),
      mode === 'bash'
        ? ['readonly_bash', ...projectToolNames]
        : mode === 'environment'
          ? ['environment_status']
          : [],
    )
    assert.equal(reads.allowSchedules, false)
    assert.equal((await skillPermission(reads, actions, call('egri_schedule', 'help'))).behavior, 'deny')
    const help = await skillPermission(reads, actions, call('environment_status', 'help'))
    if (mode === 'environment') {
      assert.match(readInstructionsFor(permissions, access.question), /local:environment_status/)
      assert.doesNotMatch(readInstructionsFor(permissions, 'check a report'), /local:environment_status/)
      assert.ok('updatedInput' in help)
      assert.match(help.updatedInput.args, /"selector"/)
      assert.match(help.updatedInput.args, /"view"/)
      assert.ok(!help.updatedInput.args.includes('00112233445566778899aabb'))
    } else assert.equal(help.behavior, 'deny')
    assert.equal(
      (await skillPermission(reads, actions, call('report'))).behavior,
      mode === 'skills' ? 'allow' : 'deny',
    )
    assert.equal(existsSync(join(staged.directory, 'skills/report/SKILL.md')), mode === 'skills')
    assert.deepEqual(staged.roots, [])
    assert.equal((await skillPermission(reads, actions, call('egri_dispatch', '{}'))).behavior, 'deny')
    if (mode !== 'bash')
      assert.equal((await skillPermission(reads, actions, call('readonly_bash', 'pwd'))).behavior, 'deny')
  }
})
