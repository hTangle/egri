import assert from 'node:assert/strict'
import { test } from 'node:test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { localServers, networkBridge, networkSchema, probeServer } from '../server/assistant-mcp.ts'
import { localQuery, sandboxProgram } from '../server/assistant-query.ts'
import { securityContext } from '../server/assistant-security.ts'
import { Store, secret, profile, key } from '../server/store.ts'
import { Hub } from '../server/hub.ts'
import { networkDefaults, type Source } from '../shared.ts'
import type { Assistant } from '../server/assistant.ts'
import { appFor } from '../server/app.ts'
import { Runtime } from '../server/runtime/manager.ts'

test('MCP discovery is passive and owner-only. A grant pins one configuration and specific tools.', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'egri-grants-'))
  const env = { ...process.env }
  process.env.HOME = home
  for (const k of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME']) delete process.env[k]
  const store = new Store(':memory:', secret())
  const hub = new Hub(store)
  const runtime = new Runtime(store, {
    roots: [home],
    files: { claude: 'fixture' },
    run: async () => {
      throw Error()
    },
  })
  const app = appFor(hub, { secure: false, runtime })
  const cookies = { egri_native: store.ticket('admin') }
  t.after(async () => {
    await app.close()
    store.db.close()
    process.env = env
    rmSync(home, { recursive: true, force: true })
  })
  const marker = join(home, 'started')
  const script = join(home, 'server.mjs')
  writeFileSync(
    script,
    `
 import {createInterface} from 'node:readline'
 import {writeFileSync} from 'node:fs'
 writeFileSync(process.argv[2],'ok')
 for await(const line of createInterface({input:process.stdin})){
   const msg=JSON.parse(line)
   if(msg.id===undefined)continue
   const result=msg.method==='initialize'?{protocolVersion:msg.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'test',version:'1'}}
   :msg.method==='tools/list'?{tools:['lookup','write'].map(name=>({name,inputSchema:{type:'object'}}))}
   :{content:[{type:'text',text:msg.params.arguments.bad?'npm'+'_'+'abcdeF012'.repeat(4):'example data'}]}
   console.log(JSON.stringify({jsonrpc:'2.0',id:msg.id,result}))
 }`,
  )
  const file = join(home, '.claude.json')
  const fixture = { command: process.execPath, args: [script, marker], env: { LOCAL_FIXTURE: secret() } }
  writeFileSync(
    file,
    JSON.stringify({
      mcpServers: { example: fixture, skip: { ...fixture, disabled: true } },
      projects: { private: { mcpServers: { skip: fixture } } },
    }),
  )
  mkdirSync(join(home, '.codex'))
  writeFileSync(
    join(home, '.codex/config.toml'),
    '[mcp_servers.docs]\nurl = "https://example.invalid/mcp"\n',
  )
  mkdirSync(join(home, '.config/opencode'), { recursive: true })
  writeFileSync(
    join(home, '.config/opencode/opencode.json'),
    JSON.stringify({ mcp: { local: { type: 'local', command: ['example'] } } }),
  )
  const url = '/api/assistant-mcp'
  assert.ok((await app.inject({ url })).statusCode >= 400)
  const info = (await app.inject({ url, cookies })).json()
  assert.deepEqual(
    info.map((v: { id: string }) => v.id),
    ['claude:example', 'codex:docs', 'opencode:local'],
  )
  assert.deepEqual(Object.keys(info[0]).sort(), ['id', 'revision'])
  assert.equal(existsSync(marker), false)
  const probe = (payload: object) => app.inject({ url, method: 'POST', payload, cookies })
  assert.equal((await probe({ ...info[0], command: 'fake' })).statusCode, 400)
  assert.equal(existsSync(marker), false)
  const grant = (await probe(info[0])).json()
  assert.deepEqual(grant.tools, ['lookup', 'write'])
  assert.ok(existsSync(marker))
  assert.ok(!JSON.stringify(grant).includes(fixture.env.LOCAL_FIXTURE))
  let allowed = true
  const security = securityContext(store.db, 'scheduled', 'test', 'test', () => allowed)
  const bridge = networkBridge(
    { servers: [{ ...grant, tools: ['lookup'] }], fetch: true, search: false },
    security,
    AbortSignal.timeout(15000),
    100,
  )
  try {
    assert.deepEqual(bridge.web, ['WebFetch'])
    assert.equal(await bridge.permission('WebSearch', {}), undefined)
    const call = (method: string, name?: string, bad = false) =>
      bridge.receive({
        server_name: bridge.servers[0],
        message: { id: 1, method, params: { name, arguments: { bad } } },
      })
    const list = await call('tools/list')
    assert.match(JSON.stringify(list), /lookup/)
    assert.doesNotMatch(JSON.stringify(list), /write/)
    assert.match(JSON.stringify(await call('tools/call', 'lookup')), /example data/)
    assert.match(JSON.stringify(await call('tools/call', 'write')), /error/)
    assert.match(JSON.stringify(await call('tools/call', 'lookup', true)), /error/)
    allowed = false
    assert.match(JSON.stringify(await call('tools/call', 'lookup')), /error/)
    allowed = true
    writeFileSync(file, JSON.stringify({ mcpServers: { example: { ...fixture, env: {} } } }))
    assert.match(JSON.stringify(await call('tools/call', 'lookup')), /error/)
    assert.equal((await probe(info[0])).statusCode, 409)
    const next = await probeServer(localServers().get('claude:example')!)
    assert.notEqual(next.revision, grant.revision)
    assert.ok(
      !JSON.stringify(store.db.prepare('SELECT * FROM assistant_audit').all()).includes('example data'),
    )
  } finally {
    await bridge.close()
  }
})

test('a personal assistant selects only the permissions of this authenticated entry point', async (t) => {
  const store = new Store(':memory:', secret())
  const hub = new Hub(store)
  t.after(async () => {
    await hub.close()
    store.db.close()
  })
  const admin = profile(store.accounts.get('admin')!)
  hub.saveMember(admin, { ...admin, ids: { feishu: 'owner' } })
  const jobs: Parameters<Assistant>[0][] = []
  hub.personal = async (job) => {
    jobs.push(job)
    return { answer: 'done' }
  }
  hub.personalRoots = []
  hub.send = async () => {}
  const grants = networkDefaults()
  grants.owner.search = true
  grants.group.fetch = true
  grants.bash = true
  grants.scheduled.servers = [{ id: 'egri:docs', revision: 'a'.repeat(64), tools: ['lookup'] }]
  assert.ok(networkSchema.safeParse(grants).success)
  assert.ok(!networkSchema.safeParse({ ...grants, group: { ...grants.group, bash: true } }).success)
  const { id } = hub.saveBot(admin, {
    id: '',
    name: 'test',
    backend: 'personal',
    users: [],
    skills: [],
    rules: [],
    prompt: '',
    enabled: true,
    assistantNetwork: grants,
  })
  hub.platformBots.feishu = id
  const ask = async (scheduled = false) => {
    const s = hub.create(admin, { bot: id })
    hub.post(
      s,
      'test',
      'web',
      undefined,
      undefined,
      undefined,
      scheduled ? { id: key(), sender: 'owner', claim() {} } : undefined,
    )
    await tick()
    return jobs.at(-1)
  }
  assert.deepEqual((await ask())?.network, grants.owner)
  assert.ok(jobs.at(-1)?.readAccess?.bashNetwork)
  assert.deepEqual((await ask(true))?.network, grants.scheduled)
  assert.equal(jobs.at(-1)?.readAccess, undefined)
  const event: Source = {
    platform: 'feishu',
    sender: 'other',
    group: true,
    mention: true,
    chat: 'team',
    id: key(),
    text: 'test',
  }
  await hub.dispatch(event)
  await tick()
  assert.deepEqual(jobs.at(-1)?.network, grants.group)
  assert.equal(jobs.at(-1)?.readAccess, undefined)
  const bot = store.bots.get(id)!
  hub.saveBot(admin, { ...bot, privateTools: false })
  assert.equal((await ask())?.network, undefined)
  assert.deepEqual((await ask(true))?.network, grants.scheduled)
  assert.throws(() => hub.saveBot(admin, { ...bot, id: '', backend: 'faq' }))
})
test(
  'network access in the isolated read-only shell requires a separate grant',
  { skip: !sandboxProgram() },
  async (t) => {
    const server = createServer((_, res) => res.end('reachable'))
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => {
      server.close()
    })
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const read = (network: boolean) =>
      localQuery(
        'if exec 3<>/dev/tcp/127.0.0.1/' + address.port + '; then echo reachable; else echo blocked; fi',
        [],
        AbortSignal.timeout(5000),
        tmpdir(),
        [],
        false,
        undefined,
        network,
      )
    assert.match(await read(false), /blocked/)
    assert.match(await read(true), /reachable/)
    if (process.platform === 'linux' && existsSync('/usr/bin/curl')) {
      const output = await localQuery(
        '/usr/bin/curl -qfsS --max-time 3 http://127.0.0.1:' + address.port,
        [],
        AbortSignal.timeout(5000),
        tmpdir(),
        [],
        false,
        undefined,
        true,
      )
      assert.match(output, /reachable/)
    }
  },
)
