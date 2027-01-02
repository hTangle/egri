import './fixtures/test-plugins.ts'
import { execFileSync } from 'node:child_process'
import { isolatedReview } from '../server/runtime/review.ts'
import { Turn } from '../server/runtime/turn.ts'
import { test } from 'node:test'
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
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { command, execute } from '../server/runner.ts'
import { assistantReads } from '../server/assistant-reads.ts'
import { localQuery, displayQuery } from '../server/assistant-query.ts'
import { environmentId, remoteQuery } from '../server/assistant-environment.ts'
import { sshArgs } from '../server/legacy-environment.ts'
import { failedToolReply } from '../server/tool-reply.ts'
import { fixture } from './feishu-fixture.ts'

const env = '12345678901234567890abcd'
test('只接受本条消息标明的一个环境编号，不能从引用、命令输出或其他 ID 猜测', () => {
  assert.equal(environmentId('帮我查 环境 ID：' + env + ' 服务状态'), env)
  assert.equal(environmentId('env_id=' + env), env)
  assert.equal(environmentId('环境编号是' + env), env)
  for (const s of [
    '上次那个环境',
    'commit ' + env,
    '> 环境 ' + env,
    '~~~\n环境 ' + env + '\n~~~',
    '环境 ' + env + '1',
    '环境 ' + env + ' 和环境 ' + 'a'.repeat(24),
  ])
    assert.equal(environmentId(s), undefined)
})
test('远端命令结构固定，目标仅来自唯一环境记录，严格校验 SSH 主机且不更新已信任清单', () => {
  const info = { deploy_machine: 'test.invalid', shell_user: 'diagnosis', ssh_port: '2222', env_id: env }
  const row = { code: 0, count: 1, data: [info] }
  const argv = sshArgs(
    env,
    row,
    remoteQuery({
      query: 'logs',
      namespace: 'apps',
      pod: 'bot-0',
      previous: true,
      lines: 23,
    }),
  )
  assert.ok(argv.includes('StrictHostKeyChecking=yes'))
  assert.ok(argv.includes('UpdateHostKeys=no'))
  assert.ok(argv.includes('BatchMode=yes'))
  assert.equal(argv.at(-1), 'kubectl --request-timeout=10s logs -n apps bot-0 --previous --tail=23')
  for (const bad of [
    { ...row, count: 2 },
    { ...row, data: [info, info] },
    ...[
      { deploy_machine: '-oX' },
      { env_id: 'wrong' },
      { ssh_port: 65536 },
      { shell_user: 'another user' },
    ].map((change) => ({ ...row, data: [{ ...info, ...change }] })),
  ])
    assert.throws(() => sshArgs(env, bad, remoteQuery({ query: 'status' })))
  for (const bad of [
    { query: 'restart' },
    { query: 'logs', namespace: 'apps', pod: '-f' },
    { query: 'logs', namespace: 'x', pod: 'foo; date' },
    { query: 'journal', unit: 'test\nfoo' },
    { query: 'status', command: 'date' },
    { query: 'pods', env_id: env },
    { query: 'journal', unit: 'sshd', lines: 5000 },
  ])
    assert.throws(() => remoteQuery(bad))
  assert.match(remoteQuery({ query: 'journal', unit: 'egri.service' }), /--no-pager/)
})
test('个人只读工具不进入群聊、咨询 Worker 和默认调用，撤销授权后工具失效', async () => {
  let enabled = true
  const spec = assistantReads(
    { question: '你好', roots: [], valid: () => enabled },
    new AbortController().signal,
    tmpdir(),
    { directory: '/private/plugin', names: new Set(), roots: [], env: {} },
  )
  const job = { agent: 'claude' as const, session: 's', id: 'j', prompt: 'test' }
  const flags = command(job, 'personal', undefined, spec)
  assert.equal(flags[flags.indexOf('--permission-mode') + 1], 'default')
  assert.equal(flags[flags.indexOf('--tools') + 1], 'Skill')
  assert.ok(!flags.includes('--safe-mode') && flags.includes('--strict-mcp-config'))
  assert.ok(!flags.some((f) => f.startsWith('mcp__')))
  assert.equal(flags[flags.indexOf('--mcp-config') + 1], '{"mcpServers":{}}')
  assert.equal(flags[flags.indexOf('--setting-sources') + 1], '')
  assert.ok(
    flags.includes('Skill') &&
      flags.includes('--plugin-dir') &&
      !flags.includes('--disable-slash-commands'),
  )
  assert.ok(!flags.join(' ').includes('environment_status'))
  for (const args of [
    command(job, 'personal'),
    command(job, 'group', undefined, spec),
    command(job, true, undefined, spec),
  ]) {
    assert.equal(args[args.indexOf('--tools') + 1], '')
    assert.ok(!args.join(' ').includes('readonly_bash'))
  }
  enabled = false
  for (const t of spec.tools) await assert.rejects(t.call({}), /authorization changed/)
})
const available =
  process.platform === 'darwin' ||
  (process.platform === 'linux' &&
    ['/usr/bin/bwrap', '/usr/local/bin/bwrap', join(homedir(), '.local/bin/bwrap')].some((p) =>
      existsSync(p),
    ))
test('只读沙箱支持管道，拒绝覆盖、创建和删除，宿主环境变量不传递', { skip: !available }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'egri-read-test-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const run = (command: string) => localQuery(command, [root], AbortSignal.timeout(5000), root)
  const sample = join(root, 'example.txt')
  writeFileSync(sample, 'hello')
  writeFileSync(join(root, '.env'), 'hidden-marker')
  assert.ok(!(await run('cat .env')).includes('hidden-marker'))
  assert.equal((await run('cat example.txt | head -1')).trim(), 'hello')
  await run('echo bad > example.txt')
  await run('mkdir blocked')
  await run('unlink example.txt')
  assert.equal(readFileSync(sample, 'utf8'), 'hello')
  assert.equal(existsSync(join(root, 'blocked')), false)
  assert.equal((await run('echo "${OPENAI_API_KEY-unset}"')).trim(), 'unset')
  assert.ok(!displayQuery('ACCESS_TOKEN=hidden\nnormal').includes('hidden'))
})
test('DSML 原文不解析为工具调用、不保存为成功答复，保留用量', () => {
  for (const tag of [
    '<｜｜DSML｜｜ calls>',
    '<｜DSML｜invoke name="Bash">',
    '<||DSML|| parameter>',
    '&lt;|DSML| invoke>',
  ]) {
    const r = failedToolReply({ answer: '准备好了' + tag, usage: { output: 321 } })
    assert.deepEqual([r.answer, r.failure, r.usage?.output], [undefined, 'toolProtocol', 321])
  }
  assert.equal(failedToolReply({ answer: 'DSML 是一种工具协议' }).answer, 'DSML 是一种工具协议')
})
for (const memory of [false, true])
  test('飞书私聊协议异常不外发、不进入下轮历史或记忆，记忆模式 ' + memory, async (t) => {
    const { hub, event, log, complete, advance, history } = fixture(t)
    hub.personalMemory = memory
    await hub.dispatch(event('查看状态'))
    await advance(510)
    complete({ answer: '<｜｜DSML｜｜ calls>synthetic-marker</｜｜DSML｜｜ calls>' })
    await advance(1)
    assert.equal(history()[1]?.role, 'error')
    assert.ok(log.some((e) => e.body.includes('工具调用格式异常')))
    assert.ok(log.every((e) => !e.body.includes('synthetic-marker')))
    let next = ''
    hub.personal = async (job) => {
      next = job.prompt
      return { answer: 'OK' }
    }
    await hub.dispatch(event('继续'))
    await advance(1)
    assert.ok(next.includes('继续') && !next.includes('synthetic-marker'))
  })

test(
  '只读快照合并已暂存和未暂存差异，支持长差异、关联代码、凭据过滤和自动清理',
  { skip: !available },
  async (t) => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'egri-review-fixture-')))
    const turn = new Turn({
      native() {
        assert.fail('不保存临时会话')
      },
      event() {},
      save() {},
    })
    t.after(() => {
      turn.close()
      rmSync(directory, { recursive: true, force: true })
    })
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        [
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'user.name=test',
          '-c',
          'user.email=test@example.invalid',
          '-c',
          'commit.gpgSign=false',
          ...args,
        ],
        { cwd: directory },
      )
    git('init', '-q')
    const path = join(directory, 'refund.js')
    writeFileSync(path, 'before\n')
    writeFileSync(join(directory, 'caller.js'), 'unchangedCaller()')
    git('add', 'caller.js', 'refund.js')
    git('commit', '-qm', 'example')
    const signal = AbortSignal.timeout(12000)
    const prompt = {
      agent: 'claude' as const,
      directory,
      text: '请评审本地的改动',
      privateTask: true as const,
      permission: 'read-only',
    }
    const review = (fn: Parameters<typeof isolatedReview>[0], range?: string) =>
      isolatedReview(fn, 'test', { ...prompt, reviewRange: range }, turn.output, signal)
    assert.match((await review(async () => assert.fail('no changes')))!, /无法准备/)
    symlinkSync('/etc/passwd', join(directory, 'escape'))
    writeFileSync(join(directory, '.env'), 'bad')
    writeFileSync(join(directory, 'hidden.ts'), 'api_key=secret987\n')
    writeFileSync(path, 'staged\n')
    git('add', 'refund.js')
    writeFileSync(path, 'staged\nunstaged\n')
    let location = ''
    await isolatedReview(
      async (_file, p, out) => {
        location = p.directory
        assert.notEqual(location, directory)
        const read = (file: string) => readFileSync(join(p.directory, 'repo-1', file), 'utf8')
        assert.match(read('diff/0001.patch'), /\+staged/)
        assert.match(read('diff/0001.patch'), /\+unstaged/)
        assert.match(read('source/caller.js'), /unchangedCaller/)
        assert.doesNotMatch(read('source/hidden.ts'), /secret987/)
        for (const name of ['escape', '.env', '.git'])
          assert.equal(existsSync(join(location, 'repo-1/source', name)), false)
        assert.doesNotMatch(p.text, /unstaged|unchangedCaller/)
        out.native('temporary')
        out.ask('try', 'Write', {}, (allowed) => assert.equal(allowed, false))
        return undefined
      },
      'test',
      prompt,
      turn.output,
      signal,
    )
    assert.ok(location && !existsSync(location))
    assert.equal(readFileSync(path, 'utf8'), 'staged\nunstaged\n')
    writeFileSync(path, 'A'.repeat(26000) + 'THE_END\napi_key=example\n')
    await review(async (_, p) => {
      const patch = readFileSync(join(p.directory, 'repo-1/diff/0001.patch'), 'utf8')
      assert.match(patch, /THE_END/)
      assert.doesNotMatch(patch, /api_key=example/)
      return undefined
    })
    git('branch', 'base')
    git('commit', '-qm', 'second')
    writeFileSync(path, 'changed after commit')
    await assert.rejects(
      isolatedReview(
        async (_, p) => {
          location = p.directory
          assert.equal(readFileSync(join(location, 'repo-1/source/refund.js'), 'utf8'), 'staged\n')
          throw Error('simulated stop')
        },
        'test',
        { ...prompt, text: '评审 base...HEAD', reviewRange: 'base...HEAD' },
        turn.output,
        signal,
      ),
      /simulated stop/,
    )
    assert.equal(existsSync(location), false)
  },
)

for (const timing of ['先到', '后到', '缺失', '派发无效'] as const)
  test('派发时用量' + timing + '，不发送工具回执或触发下一次推理', async (t) => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'egri-terminal-dispatch-')))
    const previous = process.env.PATH
    t.after(() => {
      process.env.PATH = previous
      rmSync(cwd, { recursive: true, force: true })
    })
    process.env.PATH = cwd + ':' + previous
    writeFileSync(
      join(cwd, 'claude'),
      `#!${process.execPath}
 const line = require('node:readline').createInterface({input:process.stdin})
 const send = frame=>console.log(JSON.stringify(frame))
 line.on('line',l=>{
 const f=JSON.parse(l)
 if(f.type==='control_response') { require('node:fs').writeFileSync('extra-turn','unexpected');process.exit(1) }
 if(f.type!=='user')return
 const timing=${JSON.stringify(timing)}
 send({type:'stream_event',event:{type:'message_start',message:{usage:{input_tokens:timing==='先到'?18:0,output_tokens:0}}}})
 if(timing==='先到')send({type:'stream_event',event:{type:'message_delta',usage:{output_tokens:13}}})
 const request={type:'control_request',request_id:'p',request:{subtype:'can_use_tool',tool_name:'Skill',input:{skill:'local:egri_dispatch',args:'{}'}}}
 send(request)
 if(timing==='后到') {
   send(request)
   send({type:'stream_event',parent_tool_use_id:'sub',event:{type:'message_delta',usage:{input_tokens:999}}})
   setTimeout(()=>send({type:'stream_event',event:{type:'message_delta',usage:{input_tokens:14,cache_read_input_tokens:4,output_tokens:13}}}),20)
 }
 })
`,
      { mode: 0o700 },
    )
    const signal = AbortSignal.timeout(5000)
    let called = 0
    const reads = assistantReads(
      {
        question: '评审本地改动',
        dispatchOnly: timing === '派发无效',
        roots: [],
        valid: () => true,
        dispatch: {
          schema: { name: 'egri_dispatch', description: 'test', inputSchema: {} },
          selected: () => called === 1,
          async call() {
            called++
            if (timing === '派发无效') throw Error('invalid')
            return 'pending'
          },
        },
      },
      signal,
      cwd,
      { directory: join(cwd, 'plugin'), names: new Set(), roots: [], env: {} },
    )
    const result = await execute(
      { agent: 'claude', session: 's', id: 'j', prompt: 'test' },
      'personal',
      cwd,
      signal,
      () => {},
      undefined,
      undefined,
      undefined,
      reads,
    )
    assert.equal(called, 1)
    assert.ok(!existsSync(join(cwd, 'extra-turn')))
    if (timing === '派发无效') {
      assert.match(result.error!, /未收到有效的评审分工/)
      return
    }
    assert.equal(result.error, undefined)
    if (timing === '缺失') assert.equal(result.usage, undefined)
    else {
      assert.equal(result.usage?.input, 18)
      assert.equal(result.usage?.output, 13)
      if (timing === '后到') assert.equal(result.usage?.cacheRead, 4)
    }
  })

test(
  '项目和技能以目录变量传入真实 Bash，参数中的空格和美元符号不变，结果隐藏本机目录',
  { skip: !available },
  async (t) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'egri-privacy-')))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const project = join(home, 'demo $test')
    const skill = join(home, 'skill')
    for (const root of [project, skill]) mkdirSync(root)
    writeFileSync(join(project, 'source.txt'), 'source\n')
    writeFileSync(join(skill, 'info.txt'), 'notes\n')
    const reads = assistantReads(
      { question: '查代码', valid: () => true, roots: [project] },
      AbortSignal.timeout(5000),
      home,
      { directory: home, roots: [skill], env: {}, names: new Set() },
    )
    const tool = reads.tools.find((t) => t.schema.name === 'readonly_bash')!
    assert.ok(!tool.schema.description.includes(home))
    assert.match(tool.schema.description, /demo \$test/)
    const result = await tool.call({
      command: 'cat "$EGRI_PROJECT_1/source.txt" "$EGRI_SKILL_1/info.txt"; pwd',
    })
    assert.equal(result.trim(), 'source\nnotes\ndemo $test')
  },
)

test('群摘要跟随完整正文时本轮即结束，参数损坏也不触发第二轮', async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'egri-group-answer-')))
  const previous = process.env.PATH
  t.after(() => {
    process.env.PATH = previous
    rmSync(cwd, { recursive: true, force: true })
  })
  process.env.PATH = cwd + ':' + previous
  for (const valid of [true, false]) {
    const args = valid ? JSON.stringify({ topics: [{ title: '演练', summary: '周四' }] }) : '{}'
    writeFileSync(
      join(cwd, 'claude'),
      `#!${process.execPath}
const line = require('node:readline').createInterface({input:process.stdin})
const send = frame=>console.log(JSON.stringify(frame))
line.on('line',l=>{
  const f=JSON.parse(l)
  if(f.type==='control_response') { require('node:fs').writeFileSync('unexpected','extra request');process.exit(1) }
  if(f.type!=='user')return
  const stream=event=>send({type:'stream_event',event})
  stream({type:'message_start',message:{usage:{input_tokens:12}}})
  const text=t=>stream({type:'content_block_delta',delta:{type:'text_delta',text:t}})
  text('已确定')
  text('**周四**')
  stream({type:'message_delta',usage:{output_tokens:8}})
  send({type:'control_request',request_id:'p',request:{subtype:'can_use_tool',tool_name:'Skill',input:{skill:'local:egri_topics',args:${JSON.stringify(args)}}}})
})
`,
      { mode: 0o700 },
    )
    const result = await execute(
      { agent: 'claude', session: 's', id: 'j', prompt: 'test', assistantTools: ['egri_topics'] },
      'group',
      cwd,
      AbortSignal.timeout(5000),
      () => {},
    )
    assert.equal(result.answer, '已确定**周四**')
    assert.equal(!!result.assistantCalls?.egri_topics, valid)
    assert.equal(result.usage?.output, 8)
    assert.ok(!existsSync(join(cwd, 'unexpected')))
  }
})
