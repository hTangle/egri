// Opt-in comparison with an operator-supplied, trusted previous release.
// All projects, CLI state and audit records are disposable.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sandboxProgram } from '../server/assistant-query.ts'
import { securityContext } from '../server/assistant-security.ts'
import { Store, secret, key } from '../server/store.ts'
import { deviceModel } from './device-model.ts'
import * as current from '../server/assistant-reads.ts'
import { personalAssistant } from '../server/assistant.ts'

assert.equal(process.env.EGRI_R15_LIVE, 'deepseek-1214')
const prior = process.env.EGRI_BENCH_BASE
const baseline: typeof current | undefined =
  prior && (await import(join(prior, 'server/assistant-reads.ts')))
const oldAssistant: typeof personalAssistant | undefined =
  prior && (await import(join(prior, 'server/assistant.ts'))).personalAssistant
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-scale-')))
const project = join(dir, 'demo')
const store = new Store(':memory:', secret())
const signal = AbortSignal.timeout(240000)
const tag = () => randomBytes(6).toString('hex')
const original = tag(),
  staged = tag(),
  working = tag(),
  hidden = tag()
const path = 'module61/setting.txt'
let gateway: Awaited<ReturnType<typeof deviceModel>> | undefined
try {
  mkdirSync(project)
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'gc.auto=0',
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: project, env: { PATH: '/usr/bin:/bin', HOME: dir, GIT_CONFIG_NOSYSTEM: '1' } },
    )
  git('init', '-q')
  for (let i = 0; i < 100; i++) {
    const module = join(project, 'module' + i)
    mkdirSync(module)
    for (let j = 0; j < 100; j++)
      writeFileSync(
        join(module, j + '.ts'),
        ('export const id=' + String(i * 100 + j) + ' //').padEnd(2048, 'x'),
      )
  }
  const setting = (v: string) => writeFileSync(join(project, path), 'uniqueValue=' + v + '\n')
  setting(original)
  writeFileSync(join(project, '.env'), hidden)
  writeFileSync(join(project, 'internal.txt'), hidden + '\n' + 'npm' + '_' + 'abcdeF012'.repeat(4))
  git('add', '.')
  git('commit', '-qm', 'Initial settings')
  setting(staged)
  git('add', path)
  setting(working)
  const before = git('status', '--porcelain')
  const sandbox = sandboxProgram()
  assert.ok(sandbox)
  let leaked = false
  gateway = await deviceModel(dir, 'claude', 18, 65000, (body) => {
    if (body.includes(hidden) || body.includes(project)) {
      leaked = true
      throw Error('private content')
    }
  })
  symlinkSync(gateway.cli, join(dir, 'claude'))
  const home = join(dir, 'isolated')
  mkdirSync(join(home, '.local/bin'), { recursive: true })
  if (process.platform === 'linux') symlinkSync(sandbox, join(home, '.local/bin/bwrap'))
  process.env.PATH = dir + ':/usr/bin:/bin'
  process.env.HOME = home
  process.env.TMPDIR = dir
  const valid = () => !signal.aborted
  const permissions = { bash: true, skills: false, schedules: false, environment: false, dispatch: false }
  const question = '请读 demo 项目的 module61/setting.txt，只回答 uniqueValue 的当前值。'
  const access = { valid, roots: [project], question, permissions }
  const actions = (source: typeof current) =>
    source.assistantReads(access, signal, dir, { directory: dir, names: new Set(), roots: [], env: {} })
      .tools
  async function measure(label: string, source: typeof current, name: string, args: object, match: string) {
    const tool = actions(source).find((x) => x.schema.name === name)!
    const times: number[] = []
    for (let i = 0; i < 3; i++) {
      const start = performance.now()
      const text = await tool.call(args)
      times.push(Math.round((performance.now() - start) * 10) / 10)
      assert.ok(text.includes(match) && !text.includes(hidden))
    }
    console.log(label, times, 'median ms', [...times].sort((a, b) => a - b)[1])
  }
  if (baseline)
    await measure(
      'baseline-read',
      baseline,
      'readonly_bash',
      { command: 'cat "$EGRI_PROJECT_1/' + path + '"' },
      working,
    )
  await measure('read', current, 'file_read', { path }, working)
  if (baseline)
    await measure(
      'baseline-search',
      baseline,
      'readonly_bash',
      { command: 'grep -r -F uniqueValue "$EGRI_PROJECT_1"' },
      working,
    )
  await measure('search', current, 'file_search', { text: 'uniqueValue' }, working)
  await measure(
    'scoped-shell',
    current,
    'readonly_bash',
    { command: 'cat "$EGRI_PROJECT_1/' + path + '"', paths: [path] },
    working,
  )
  await measure('status', current, 'git_status', {}, 'MM ' + path)
  await measure('show', current, 'git_show', { path }, original)
  await measure('staged', current, 'git_diff', { path, staged: true }, staged)
  await measure('working', current, 'git_diff', { path }, working)
  async function ask(
    label: string,
    assistant: typeof personalAssistant,
    source: typeof current,
    prompt: string,
    expected: string[],
  ) {
    store.db.exec('DELETE FROM assistant_audit')
    const start = performance.now()
    const result = await assistant(
      {
        agent: 'claude',
        botModel: 'auto/deepseek-v4.1-flash-1214[1m]',
        id: key(),
        session: key(),
        security: securityContext(store.db, 'owner', 'test', 'demo', valid),
        system: source.readInstructionsFor(permissions, prompt),
        prompt,
        readAccess: { ...access, question: prompt },
      },
      signal,
    )
    const events = store.db
      .prepare('SELECT tool,decision FROM assistant_audit ORDER BY seq')
      .all()
      .map((e) => [e.tool, e.decision])
    const passed = expected.every((value) => result.answer?.includes(value))
    console.log(
      label,
      JSON.stringify({ ms: Math.round(performance.now() - start), passed, events, leaked }),
    )
    assert.ok(!leaked && passed)
    return events
  }
  if (baseline && oldAssistant) await ask('old-cli', oldAssistant, baseline, question, [working])
  const fresh = await ask('new-cli', personalAssistant, current, question, [working])
  assert.ok(fresh.some(([op]) => op === 'file_read'))
  const evidence = await ask(
    'git-cli',
    personalAssistant,
    current,
    '请核对 demo 项目 module61/setting.txt 的 uniqueValue，当前提交、暂存区和工作区各是什么值？依次只列出三个实际值。',
    [original, staged, working],
  )
  assert.ok(evidence.some(([op]) => op === 'git_diff'))
  gateway.assertUsed()
  assert.deepEqual(git('status', '--porcelain'), before)
  assert.ok(!readdirSync(dir).some((n) => /^egri-(view|read|assistant)-/.test(n)))
} finally {
  try {
    await gateway?.close()
  } finally {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
}
