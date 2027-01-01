import './fixtures/test-plugins.ts'
// Real Claude CLI, synthetic registration and SSH. No channel, project, business
// environment, or real user message is used. Only run with explicit opt-in.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { environmentId, environmentTool } from '../server/assistant-environment.ts'
import { remoteFailure } from '../server/legacy-environment.ts'
import { assistantReads, readInstructions } from '../server/assistant-reads.ts'
import { stageSkills } from '../server/assistant-skills.ts'
import { execute } from '../server/runner.ts'
import { deviceModel } from './device-model.ts'

assert.equal(process.env.EGRI_R15_LIVE, 'deepseek-1214')
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-diagnosis-')))
let gateway: Awaited<ReturnType<typeof deviceModel>> | undefined
try {
  gateway = await deviceModel(dir, 'claude', 14)
  symlinkSync(gateway.cli, join(dir, 'claude'))
  process.env.PATH = dir + ':/usr/bin:/bin'
  const home = join(dir, 'isolated')
  const localSkills = join(home, '.claude/skills')
  mkdirSync(localSkills, { recursive: true })
  const skill = join(localSkills, 'example-env-query')
  mkdirSync(join(skill, 'scripts'), { recursive: true })
  writeFileSync(join(skill, 'SKILL.md'), 'Offline test fixture')
  writeFileSync(join(skill, 'scripts/lookup.sh'), `ssh -p 22 fixture@fixture.invalid "$2"`)
  process.env.TMPDIR = dir
  for (const scenario of ['available', 'denied']) {
    const cwd = join(dir, scenario)
    mkdirSync(cwd)
    const signal = AbortSignal.timeout(90000)
    const id = randomBytes(12).toString('hex')
    const machine = 'node-' + randomBytes(3).toString('hex')
    const label = 'pool-' + randomBytes(3).toString('hex')
    const prompt =
      '{"Environment":"https://example.invalid/#/operations?product_id=' +
      randomBytes(12).toString('hex') +
      '&env_id=' +
      id +
      '"} 这个环境上的 demo-cache 怎么都跑到同一台机器上了？'
    assert.equal(environmentId(prompt), id)
    const check = () => signal.throwIfAborted()
    const calls: string[] = []
    const skills = await stageSkills(cwd, home)
    assert.ok(skills.environmentSkill)
    const access = assistantReads({ question: prompt, roots: [], valid: () => true }, signal, cwd, skills)
    assert.ok(access.tools.some((item) => item.schema.name === 'environment_status'))
    const tool = environmentTool(id, signal, check, skills.environmentSkill, {
      request: async (_url, options) => {
        assert.deepEqual(JSON.parse(String(options?.body)), { env_id: id })
        return Response.json({
          code: 0,
          count: 1,
          data: [{ deploy_machine: 'fixture.invalid', shell_user: 'fixture', ssh_port: 22, env_id: id }],
        })
      },
      run: async (_bin, args) => {
        const command = args.at(-1)!
        const resource = / get (\w+)/.exec(command)?.[1] ?? 'other'
        calls.push(resource)
        if (scenario === 'denied')
          throw remoteFailure(255, 'fixture@fixture.invalid: Permission denied (publickey).')
        if (resource === 'pods')
          return (
            'NS POD PHASE NODE OWNER\napps demo-cache-a Running ' +
            machine +
            ' demo-cache-rs\napps demo-cache-b Running ' +
            machine +
            ' demo-cache-rs'
          )
        if (resource === 'pod' && /get pod demo-cache-[ab] -n apps /.test(command))
          return (
            'nodeName=' +
            machine +
            '\nschedulerName=default-scheduler\nnodeSelector={"pool":"' +
            label +
            '"}\naffinity=\ntopologySpreadConstraints=\ntolerations='
          )
        if (resource === 'nodes')
          return (
            'NODE UNSCHEDULABLE TAINTS CPU MEMORY\n' +
            machine +
            ' false <none> 4 8Gi' +
            (command.includes(' -l pool=' + label + ' ') ? '' : '\nnode-other false <none> 8 16Gi')
          )
        return '没有更多记录。'
      },
    })
    const result = await execute(
      {
        agent: 'claude',
        session: scenario,
        id: scenario,
        prompt,
        system: readInstructions,
        botModel: 'auto/deepseek-v4.1-flash-1214[1m]',
      },
      'personal',
      cwd,
      signal,
      () => {},
      undefined,
      undefined,
      undefined,
      {
        ...access,
        tools: access.tools.map((item) => (item.schema.name === tool.schema.name ? tool : item)),
      },
    )
    assert.ok(!result.error)
    const answer = result.answer ?? ''
    console.log(scenario, calls, answer.slice(0, 420))
    assert.ok(calls.length)
    assert.ok(!answer.includes(id) && !answer.includes('environment_status'))
    if (scenario === 'available') {
      assert.ok(calls.includes('pods') && calls.includes('pod'))
      assert.ok(answer.includes(label) && answer.includes(machine))
    } else {
      assert.equal(calls.length, 1)
      assert.match(answer, /认证|身份验证|登录/)
      assert.doesNotMatch(answer, /常见原因|kubectl|nodeSelector|亲和性|fixture.invalid/)
    }
  }
  gateway.assertUsed()
} finally {
  try {
    await gateway?.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
