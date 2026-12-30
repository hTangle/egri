// Run as a standalone process on the Linux host. No real chat transport or projects.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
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
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { liveMr } from './mr-cross-live.ts'
import { personalAssistant } from '../server/assistant.ts'
import { deviceModelId as model } from '../server/model-id.ts'
import { ProcessLease } from '../server/runtime/process-pool.ts'
import { deviceModel } from './device-model.ts'
import { privateFixture, until } from './private-dispatch-fixture.ts'
import { codeProject } from './code-project.ts'
import { key } from '../server/store.ts'

assert.equal(process.env.EGRI_R15_LIVE, 'deepseek-1214')
assert.equal(process.platform, 'linux')
const root = realpathSync(mkdtempSync(join(tmpdir(), 'egri-batch-live-')))
const gateways: Awaited<ReturnType<typeof deviceModel>>[] = []
const url = process.argv[2] === '--mr' ? process.argv[3] : undefined
const withReview = process.argv.includes('--review')
const original = ProcessLease.prototype.launch
let f: Awaited<ReturnType<typeof privateFixture>> | undefined
const files = {
  claude: realpathSync(join(homedir(), '.local/bin/claude')),
  codex: realpathSync(process.env.EGRI_CODEX_BIN!),
  opencode: realpathSync(join(homedir(), '.opencode/bin/opencode')),
}
try {
  for (const agent of ['claude', 'codex', 'opencode'] as const) {
    mkdirSync(join(root, agent))
    gateways.push(
      await deviceModel(join(root, agent), agent, url ? Number.MAX_SAFE_INTEGER : 14, url ? 180000 : 50000),
    )
  }
  const [claude, codex, opencode] = gateways
  const fake = join(root, 'home')
  mkdirSync(join(fake, '.local/bin'), { recursive: true })
  const bubble = join(homedir(), '.local/bin/bwrap')
  if (existsSync(bubble)) symlinkSync(bubble, join(fake, '.local/bin/bwrap'))
  mkdirSync(join(root, 'bin'))
  symlinkSync(claude.cli, join(root, 'bin/claude'))
  const config = join(fake, '.config/opencode')
  mkdirSync(config, { recursive: true })
  const gateway = 'http://127.0.0.1:3425/v1'
  const provider = {
    package: 'aisdk:@ai-sdk/openai-compatible',
    name: 'Egri Gateway',
    settings: { baseURL: gateway },
    models: { [model]: {} },
  }
  writeFileSync(
    join(config, 'opencode.json'),
    JSON.stringify({ model: 'gateway/' + model, providers: { gateway: provider } }),
  )
  process.env.HOME = fake
  process.env.TMPDIR = root
  process.env.PATH = join(root, 'bin') + ':/usr/bin:/bin'
  // Redirect only the final transport, preserving bwrap mounts, CLI and approval settings.
  ProcessLease.prototype.launch = function (file, args, cwd, env) {
    assert.equal(file.endsWith('/bwrap'), true)
    if (args.includes(files.claude)) {
      env.ANTHROPIC_BASE_URL = claude.endpoint
      env.ANTHROPIC_AUTH_TOKEN = claude.testToken
      env.ANTHROPIC_MODEL = model
      env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
      env.DISABLE_AUTOUPDATER = '1'
    } else if (args.includes(files.codex)) {
      assert.ok(args.some((x) => x.includes(gateway)))
      args = args.map((arg) => arg.replace(gateway, codex.endpoint + '/v1'))
    } else {
      assert.ok(args.includes(files.opencode))
      const path = env.OPENCODE_CONFIG!
      assert.ok(path.startsWith(root + '/egri-review-'))
      const content = JSON.parse(readFileSync(path, 'utf8'))
      assert.equal(content.providers.gateway.settings.baseURL, gateway)
      content.providers.gateway.settings.baseURL = opencode.endpoint + '/v1'
      writeFileSync(path, JSON.stringify(content))
    }
    return original.call(this, file, args, cwd, env)
  }
  if (url) await liveMr(url, files, gateways)
  else await synthetic()
} finally {
  ProcessLease.prototype.launch = original
  try {
    await f?.cleanup()
  } finally {
    try {
      await Promise.all(gateways.map((g) => g.close()))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
}

async function synthetic() {
  const [claude] = gateways
  let started = 0,
    peak = 0,
    reviews = 0
  const { execute } = await import('../server/runtime/execute.ts')
  f = await privateFixture(
    async (job, sig, progress) => {
      assert.equal(job.botModel, model)
      return personalAssistant(job, sig, progress)
    },
    async (file, p, out, signal) => {
      assert.equal(p.model, p.agent === 'opencode' ? 'gateway/' + model : model)
      assert.equal(p.permission, 'read-only')
      assert.ok(p.reviewWork?.sourceOnly && p.reviewWork.bundle)
      if (p.reviewWork.context) {
        assert.equal(started, 0)
        assert.ok(p.reviewWork.context.includes('result'))
        reviews++
      }
      peak = Math.max(peak, ++started)
      try {
        const error = await execute(file, p, out, signal)
        console.log('worker', p.agent, error ? 'failed' : 'finished')
        return error
      } finally {
        started--
      }
    },
    model,
    files,
    model,
  )
  const fixture = f
  const p = codeProject()
  try {
    const repo = join(f.directory, 'invoice-service')
    p.git('clone', '-q', '--local', p.directory, repo)
    const commits: string[] = []
    for (let n = 0; n < 90; n++)
      writeFileSync(join(repo, 'a-client' + n + '.ts'), 'export const pricing=invoicePrice()')
    p.git('-C', repo, 'add', '.')
    for (const version of ['1.0.0', '2.0.0']) {
      writeFileSync(
        join(repo, 'price.ts'),
        'export function invoicePrice(){return ' + (version === '1.0.0' ? 713 : 929) + '}',
      )
      p.git('-C', repo, 'add', 'price.ts')
      p.git('-C', repo, 'commit', '-qm', 'version')
      p.git('-C', repo, 'update-ref', 'refs/remotes/origin/v' + version, 'HEAD')
      commits.push(p.git('-C', repo, 'rev-parse', 'HEAD').toString().trim())
    }
    const bot = f.hub.platformBots.feishu!
    const b = f.store.bots.get(bot)!
    f.store.bots.put({ ...b, defaultGroupRule: { activity: 'mention', reply: 'chat' } })
    f.store.repositoryAccess.put({ id: bot, revision: key(), defaultVisible: true, repositories: [] })
    const ask = () =>
      fixture.hub.sharing!.answer(
        {
          id: key(),
          text: '请比较 invoice-service 在 1.0.0 和 2.0.0 的 invoicePrice 返回值，给出两个数字。',
          sender: 'synthetic',
          chat: 'isolated',
          platform: 'feishu',
          group: true,
          mention: true,
        },
        () => true,
      )
    const text = await ask()
    assert.ok(
      text &&
        commits.every((c) => text.includes(c.slice(0, 8))) &&
        text.includes('713') &&
        text.includes('929'),
      'missing version evidence',
    )
    f.store.repositoryAccess.put({ id: bot, revision: key(), defaultVisible: false, repositories: [] })
    assert.match((await ask())!, /未读取源码/)
    claude.assertUsed(1)
    console.log('PASS P0 two versions, denial after revoke, only one model call')
    rmSync(repo, { recursive: true, force: true })
  } finally {
    p.dispose()
  }
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Egri',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ],
      { cwd: fixture.directory },
    )
  git('init', '-q')
  const marks = ['折扣', '退款', '库存'].map(() => randomBytes(4).toString('hex'))
  const path = join(f.directory, 'orders.ts')
  writeFileSync(
    path,
    ['折扣', '退款', '库存']
      .map(
        (n, i) =>
          '// ' +
          n +
          ' 标记 ' +
          marks[i] +
          '\nexport const rule' +
          i +
          '=(amount:number)=>amount>' +
          (100 + i),
      )
      .join('\n'),
  )
  git('add', 'orders.ts')
  git('commit', '-qm', 'sample')
  writeFileSync(path, 'uncommitted_private')
  f.submit(
    'parallel',
    withReview
      ? '帮我查一下 egri-playground 里折扣和退款的临界值有没有算错，这两块独立查。等两边都有结论了，再找人对照源码交叉复核，顺带看看库存规则，最后给我一份汇总。每条规则都附上标记原文和行号。只看已提交的代码，不要改动或记忆。'
      : '请在 egri-playground 项目对已提交源码做只读分析，排查折扣、退款、库存三个规则的边界条件，各自给出负责规则的标记原文和行号，最后汇总。不要修改、运行或记忆。',
  )
  await until(() => !!fixture.cards.length || !!fixture.texts.length, 80000)
  assert.ok(f.cards[0]?.content.includes('并行只读分析 · 3 个 Agent'), 'no three-way proposal')
  assert.equal(started, 0)
  assert.equal((await f.decide(0)).toast.type, 'success')
  await until(() => fixture.posts.length > 0, 240000)
  const result = f.posts[0].text
  console.log({
    peak,
    received: marks.map((m) => result.includes(m)),
    sessions: f.runtime.index().sessions.map((s) => [s.agent, s.permission]),
    reports: f.posts.length,
  })
  const entries = f.hub.native!.dispatches.history(f.session)
  for (const item of entries) {
    const detail = f.hub.native!.dispatches.history(f.session, item.id)[0]
    console.log({
      title: detail?.title,
      state: item.state,
      length: detail?.answer?.length,
      marks: marks.map((m) => detail?.answer?.includes(m)),
    })
  }
  assert.equal(entries.filter((e) => e.state === 'done').length, 3)
  assert.equal(peak, withReview ? 2 : 3)
  assert.equal(reviews, withReview ? 1 : 0)
  const verified = result.match(/原文已核对/g)?.length ?? 0
  console.log({ verified, reviews })
  assert.ok(verified > 0, 'expected verified evidence')
  assert.ok(marks.every((m) => result.includes(m)) && !result.includes('uncommitted_private'))
  assert.equal(f.posts.length, 1)
  assert.equal(f.cards.length, 1)
  for (const g of gateways) g.assertUsed()
}
