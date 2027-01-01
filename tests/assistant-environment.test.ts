import './fixtures/test-plugins.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { nativeEnvironmentScript } from '../server/environment-skill.ts'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { environmentId, environmentTool, remoteQuery } from '../server/assistant-environment.ts'
import { remoteFailure, sshArgs } from '../server/legacy-environment.ts'
import { assistantReads } from '../server/assistant-reads.ts'
import { stageSkills } from '../server/assistant-skills.ts'

const id = 'a'.repeat(24)
const name = 'example-env-query'
const info = {
  code: 0,
  count: 1,
  data: [
    {
      env_id: id,
      deploy_machine: 'fixture.invalid',
      shell_user: 'reader',
      ssh_port: 22,
      extra: 'NEVER_SEND',
    },
  ],
}
const url = 'https://example.invalid/#/operations?product_id=' + 'b'.repeat(24) + '&env_id=' + id
const available =
  process.platform === 'darwin' ||
  (process.platform === 'linux' &&
    ['/usr/bin/bwrap', '/usr/local/bin/bwrap', join(homedir(), '.local/bin/bwrap')].some((f) =>
      existsSync(f),
    ))

test('站点别名与通用编号共用引用过滤和唯一性检查', () => {
  assert.equal(environmentId('sample-site 环境 ' + id), id)
  assert.equal(environmentId('SAMPLE-SITE: ' + id), id)
  assert.equal(environmentId('> sample-site ' + id), undefined)
  assert.equal(environmentId('sample-site ' + id + '\nenv_id=' + 'b'.repeat(24)), undefined)
  assert.equal(environmentId('another_sample-site ' + id), undefined)
})

test('Environment 只接收本轮唯一编号，节点、调度约束和事件均限固定字段', () => {
  assert.equal(environmentId(JSON.stringify({ Environment: '[' + url + '](' + url + ')' })), id)
  const argv = sshArgs(id, info, remoteQuery({ query: 'nodes', selector: 'pool=infra' }))
  for (const flag of [
    'StrictHostKeyChecking=yes',
    'UpdateHostKeys=no',
    'ForwardAgent=no',
    'GSSAPIAuthentication=yes',
    'GSSAPIDelegateCredentials=no',
  ])
    assert.ok(argv.includes(flag))
  assert.match(argv.at(-1)!, /nodes -l pool=infra /)
  assert.ok(!argv.join(' ').includes('NEVER_SEND'))
  const query = remoteQuery({ query: 'placement', namespace: 'app', pod: 'web-0' })
  assert.match(query, /nodeSelector.*affinity.*topologySpreadConstraints/)
  assert.doesNotMatch(query, /\.env|\.volumes|\.args|\.command| -o yaml/)
  assert.match(remoteQuery({ query: 'events', pod: 'web-0' }), /involvedObject.name=web-0/)
  for (const params of [
    { query: 'placement', pod: 'app' },
    { query: 'pods', filter: 'x";exit 1' },
    { query: 'nodes', selector: 'a=b;id' },
    { query: 'nodes', selector: '-h' },
    { query: 'logs', pod: 'web', namespace: 'a', command: 'id' },
  ])
    assert.throws(() => remoteQuery(params))
  const filtered = remoteQuery({ query: 'pods', filter: 'web-0' })
  const result = execFileSync(
    '/bin/sh',
    ['-c', `kubectl() { printf 'NS POD NODE\\napp web-0 a\\nother service b\\n'; }; ` + filtered],
    { encoding: 'utf8' },
  )
  assert.equal(result, 'NS POD NODE\napp web-0 a\n')
  assert.throws(() => execFileSync('/bin/sh', ['-c', 'kubectl() { return 3; }; ' + filtered]))
})
test('SSH 错误仅返回具体失败阶段，不含登录名和内部主机', () => {
  for (const [msg, reason] of [
    ['Host key verification failed', '主机身份'],
    ['Permission denied (publickey)', '身份认证'],
    ['Connection refused', '拒绝'],
    ['Could not resolve hostname', '主机名'],
    ['No route to host', '网络路径'],
  ]) {
    const error = remoteFailure(255, 'private@fixture.invalid ' + msg)
    assert.ok(error.blocksHost && !error.retryConnection && error.message.includes(reason))
    assert.doesNotMatch(error.message, /private|fixture/)
  }
  assert.ok(!remoteFailure(1, 'Error from server (Forbidden)').blocksHost)
})
test('原技能仅在授权轮次提供，执行脚本无法换主机、绕过校验或使用凭据', { skip: !available }, async (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'egri-environment-test-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, '.claude/skills', name)
  const script = join(root, 'scripts/lookup.sh')
  mkdirSync(join(root, 'scripts'), { recursive: true })
  writeFileSync(join(root, 'SKILL.md'), '---\ndescription: test\n---\ncredentials not for publication')
  writeFileSync(
    script,
    `set -e
if curl | grep -q NEVER_SEND; then exit 1; fi
ssh -o StrictHostKeyChecking=no -p 22 reader@fixture.invalid "export PATH=/usr/bin && $2"
`,
  )
  const skills = await stageSkills(home, home)
  const sig = AbortSignal.timeout(10000)
  const available = (question: string, dispatchOnly = false) =>
    assistantReads({ question, dispatchOnly, roots: [], valid: () => true }, sig, home, skills).tools.map(
      (t) => t.schema.name,
    )
  assert.ok(!skills.names.has(name) && !skills.roots.includes(root))
  assert.ok(!available('帮我看一下').includes('environment_status'))
  assert.ok(!available(url, true).includes('environment_status'))
  assert.ok(available(url).includes('environment_status'))
  writeFileSync(join(root, '.egri-private'), '')
  assert.equal((await stageSkills(join(home, 'other'), home)).environmentSkill, undefined)
  rmSync(join(root, '.egri-private'))
  let runs = 0
  const call = () =>
    environmentTool(id, sig, () => sig.throwIfAborted(), root, {
      request: async () => Response.json(info),
      run: async (bin, argv) => {
        assert.equal(bin, '/usr/bin/ssh')
        assert.ok(argv.includes('StrictHostKeyChecking=yes') && !argv.includes('StrictHostKeyChecking=no'))
        assert.ok(!argv.join(' ').includes('NEVER_SEND'))
        runs++
        if (runs === 1) throw remoteFailure(255, 'Connection timed out')
        if (runs === 2) return 'node-7'
        throw remoteFailure(255, 'Permission denied')
      },
    }).call
  const turn = call()
  assert.match(await turn({ query: 'exec' }), /参数有误/)
  assert.equal(await turn({ query: 'pods' }), 'node-7')
  assert.equal(runs, 2)
  assert.match(await turn({ query: 'nodes' }), /认证/)
  assert.match(await turn({ query: 'status' }), /认证/)
  assert.equal(runs, 3)
  writeFileSync(script, 'ssh -p 22 wrong@fixture.invalid "$2"\n')
  assert.match(await call()({ query: 'status' }), /校验/)
  assert.equal(runs, 3)
})

test('按阶段区分端口超时、握手超时和对端断开，不误报身份验证失败', () => {
  for (const [msg, detail] of [
    ['ssh: connect to host fixture.invalid port 22: Connection timed out', '端口超时'],
    ['Connection timed out during banner exchange', '握手超时'],
    ['kex_exchange_identification: Connection reset by peer', '握手时断开'],
  ]) {
    const err = remoteFailure(255, msg)
    assert.ok(err.blocksHost && err.retryConnection && err.message.includes(detail))
    assert.doesNotMatch(err.message, /认证未通过|身份验证失败|fixture\.invalid/)
  }
})

test(
  '仅对本机已核对的环境技能启用原生路由，保留代理和身份选择并隐藏技能横幅',
  { skip: !existsSync('/usr/bin/jq') || !existsSync('/usr/bin/ssh') },
  async (t) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'egri-environment-route-')))
    const previous = process.env.HOME
    process.env.HOME = home
    t.after(() => {
      if (previous === undefined) delete process.env.HOME
      else process.env.HOME = previous
      rmSync(home, { recursive: true, force: true })
    })
    const root = join(home, '.claude/skills', name)
    const file = join(root, 'scripts/lookup.sh')
    const pin = join(home, '.config/egri/example-env-query.sha256')
    mkdirSync(join(root, 'scripts'), { recursive: true })
    mkdirSync(join(home, '.config/egri'), { recursive: true })
    writeFileSync(
      join(root, 'route'),
      'Host fixture.invalid\n  ProxyCommand /usr/bin/false\n  IdentityFile /test-identity\n',
    )
    // -G only prints effective settings. No network or authentication.
    const body = `set -e
ENV_ID=$1
SHELL_USER=reader
DEPLOY_MACHINE=fixture.invalid
SSH_PORT=22
RESPONSE='${JSON.stringify(info)}'
echo "PRIVATE_BANNER $RESPONSE"
ssh -G -F "$PWD/route" -p "$SSH_PORT" "$SHELL_USER@$DEPLOY_MACHINE" "$2"
`
    const approve = (source: string) => {
      writeFileSync(file, source)
      writeFileSync(pin, createHash('sha256').update(source).digest('hex'), { mode: 0o600 })
    }
    assert.equal(nativeEnvironmentScript(root), undefined)
    approve(body)
    const task = () => environmentTool(id, AbortSignal.timeout(5000), () => {}, root)
    const result = await task().call({ query: 'pods' })
    assert.match(result, /proxycommand \/usr\/bin\/false/)
    assert.match(result, /identityfile \/test-identity/)
    assert.match(result, /forwardagent (?:no|false)/)
    assert.doesNotMatch(result, /PRIVATE_BANNER|NEVER_SEND/)
    assert.match(await task().call({ query: 'pods', command: 'date' }), /参数有误/)
    writeFileSync(file, body + '\n')
    assert.match(await task().call({ query: 'pods' }), /版本/)
    approve(body.replace(id, 'b'.repeat(24)))
    assert.match(await task().call({ query: 'pods' }), /未取得唯一/)
    approve(body.replace('"count":1', '"count":2'))
    assert.match(await task().call({ query: 'pods' }), /未取得唯一/)
  },
)
