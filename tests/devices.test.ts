import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID, randomBytes } from 'node:crypto'
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  renameSync,
  symlinkSync,
  existsSync,
  statSync,
  writeFileSync,
  readFileSync,
} from 'node:fs'
import { connect } from 'node:net'
import { createInterface } from 'node:readline'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { change, Directory } from '../server/devices/directory.ts'
import { discover } from '../server/devices/discover.ts'
import { listenDevices } from '../server/devices/bridge.ts'
import {
  digest,
  codeFor,
  identity,
  proof,
  token,
  verified,
  version,
  type Meta,
} from '../server/devices/protocol.ts'
import { Records, Store, secret } from '../server/store.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { Hub } from '../server/hub.ts'
import { appFor } from '../server/app.ts'
import { restore, snapshot } from '../ops/snapshot.ts'
import { entries, sections } from '../src/sessions.ts'
import type { RemoteIndex, Snapshot } from '../shared.ts'

function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-peer-')))
  const home = join(dir, 'state')
  mkdirSync(home)
  const admin = secret()
  const store = new Store(join(home, 'egri.sqlite'), admin)
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, home, store, admin }
}
const project = { id: digest('a'), name: 'portal' }
const other = { id: digest('b'), name: 'portal' }
const meta: Meta = { name: 'Mac', os: 'darwin', agents: ['claude'], projects: [project, other] }
const peer = digest('mac')
function pair(directory: Directory) {
  const request = randomUUID()
  directory.pending.set(request, {
    id: request,
    meta,
    code: 'AA22BB33',
    peer,
    expires: Date.now() + 5000,
    finish: () => {},
  })
  directory.apply({ op: 'approve', request, projects: [project.id], code: 'AA22BB33' })
}
test('Mac discovery needs both selections, redacts titles and rejects changed folders', (t) => {
  const { dir, home, store } = fixture(t)
  const paths = ['first/portal', 'second/portal', 'third'].map((p) => join(dir, p))
  const saved = new Records<{ id: string }>(store.db, 'chosen_projects')
  const sessions = new Records<{ id: string; [key: string]: unknown }>(store.db, 'runtime_sessions')
  for (const id of paths) {
    mkdirSync(id, { recursive: true })
    saved.put({ id })
    sessions.put({
      id,
      agent: 'opencode',
      machine: 'local',
      directory: id,
      title: 'only ' + id,
      updated: 1,
      active: true,
      nativeId: 'secret-id',
    })
  }
  const row = {
    agent: 'claude',
    machine: 'local',
    directory: paths[0],
    updated: 2,
    active: true,
    title: 'read',
    thinking: true,
    checkpoint: { approvals: 1 },
  }
  sessions.put({ ...row, id: 'c' })
  sessions.put({ ...row, id: 'codex', agent: 'codex', title: 'api_key=secret-value' })
  sessions.put({ ...row, id: 'dispatch', dispatchTurn: true, title: 'private dispatch' })
  sessions.put({ ...row, id: 'review', mrReview: true, title: 'private review' })
  const seed = token()
  const all = discover(home, seed)
  assert.equal(all.sessions.length, 0)
  const [a, b, c] = paths.map((path) => all.projects.find((p) => p.path === path)!)
  assert.notEqual(a.id, b.id)
  const view = discover(home, seed, [a, b], [a.id, c.id])
  assert.equal(view.projects.length, 2)
  assert.equal(view.sessions.length, 3)
  assert.ok(view.sessions.every((s) => s.project === a.id))
  assert.equal(view.sessions.find((s) => s.title === 'read')?.state, 'pending')
  assert.equal(view.sessions.filter((s) => s.title === '未共享标题').length, 2)
  assert.doesNotMatch(JSON.stringify(view.sessions), /portal|secret-|dispatch|review|nativeId|checkpoint/)
  const moved = paths[0] + '-moved'
  renameSync(a.path, moved)
  symlinkSync(moved, a.path)
  assert.equal(discover(home, seed, [a], [a.id]).projects.length, 0)
  rmSync(a.path)
  mkdirSync(a.path)
  assert.equal(discover(home, seed, [a], [a.id]).sessions.length, 0)
  saved.delete(b.path)
  assert.equal(discover(home, seed, [b], [b.id]).projects.length, 0)
})

test('approval expires, only allows offered projects and cannot replay a stale revision', (t) => {
  const d = new Directory(fixture(t).home)
  const request = randomUUID()
  const ref = { id: request, meta, code: 'AA22BB33', peer, expires: Date.now() - 1, finish: () => {} }
  d.pending.set(request, ref)
  const approve = { op: 'approve', request, code: ref.code, projects: [project.id] } as const
  assert.throws(() => d.apply({ ...approve, projects: [project.id] }), /失效/)
  ref.expires += 60000
  assert.throws(() => d.apply({ ...approve, projects: [digest('other')] }), /变化/)
  assert.ok(!change.safeParse({ ...approve, projects: [] }).success)
  d.apply({ ...approve, projects: [project.id] })
  assert.throws(() => d.apply({ ...approve, projects: [project.id] }), /失效/)
  d.apply({ op: 'scope', revision: 1, id: peer, projects: [] })
  assert.throws(() => d.apply({ op: 'scope', revision: 1, id: peer, projects: [project.id] }), /变化/)
  assert.deepEqual(d.view().devices[0].allowed, [])
  assert.throws(
    () => d.apply({ op: 'scope', revision: 2, id: peer, projects: [other.id, other.id] }),
    /变化/,
  )
})

test(
  'loopback bridge checks both identities, rejects replay, off-scope data and extra fields',
  { timeout: 7500 },
  async (t) => {
    const d = new Directory(fixture(t).home)
    const bridge = await listenDevices(d, 0)
    const key = identity()
    async function client() {
      const socket = connect(bridge.port, '127.0.0.1')
      const reader = createInterface({ input: socket })[Symbol.asyncIterator]()
      async function read() {
        const next = await reader.next()
        assert.ok(!next.done)
        return JSON.parse(next.value)
      }
      const greet = await read()
      const send = (v: object) => socket.write(JSON.stringify(v) + '\n')
      return { greet, read, send }
    }
    try {
      const first = await client()
      const auth = { type: 'hello', v: version, key: key.public, challenge: token(), pair: true, meta }
      const msg = { ...auth, signature: proof(key, [first.greet.nonce, auth]) }
      first.send(msg)
      for (let i = 0; !d.pending.size && i < 100; i++) await pause(5)
      const request = d.view().requests[0]
      assert.ok(request)
      assert.ok(!('code' in request))
      d.apply({
        op: 'approve',
        request: request.id,
        code: codeFor(first.greet.nonce, key.public),
        projects: [project.id],
      })
      const { signature, ...grant } = await first.read()
      assert.ok(
        verified(
          first.greet.key,
          [auth.challenge, first.greet.nonce, digest(key.public), grant],
          signature,
        ),
      )
      const valid = { type: 'index', revision: 1, visible: [project.id], sessions: [] }
      first.send(valid)
      assert.equal((await first.read()).type, 'ack')
      const replay = await client()
      replay.send(msg)
      assert.equal((await replay.read()).type, 'denied')
      first.send({ ...valid, visible: [other.id] })
      assert.equal((await first.read()).type, 'denied')
      const again = await client()
      const reconnect = { ...auth, pair: false }
      again.send({ ...reconnect, signature: proof(key, [again.greet.nonce, reconnect]) })
      assert.equal((await again.read()).type, 'grant')
      again.send({ ...valid, messages: ['blocked'] })
      assert.equal((await again.read()).type, 'denied')
      assert.deepEqual(d.view().devices[0].sessions, [])
    } finally {
      await bridge.close()
    }
  },
)

test('only native owner can see or change the directory and the peer ID cannot reach the local runtime', async (t) => {
  const { store, home } = fixture(t)
  const d = new Directory(home)
  pair(d)
  const runtime = new Runtime(store, { roots: [], files: {} })
  const app = appFor(new Hub(store), { runtime, devices: { directory: d, port: 43279 } })
  try {
    const call = (who: string, path: string, payload: object) =>
      app.inject({
        method: 'POST',
        url: '/api/' + path,
        payload,
        cookies: { egri_native: who ? store.ticket(who) : '' },
      })
    for (const role of ['admin', 'dev', 'member', 'botAdmin'] as const) {
      store.accounts.put({ ...store.accounts.get('admin')!, id: 'other', role, digest: secret() })
      assert.equal((await call('other', 'runtime', { op: 'index' })).statusCode, 403)
      assert.equal(
        (await call('other', 'devices', { op: 'revoke', id: peer, revision: 1 })).statusCode,
        403,
      )
    }
    assert.equal((await call('', 'devices', { op: 'revoke', id: peer, revision: 1 })).statusCode, 401)
    const result = await call('admin', 'runtime', { op: 'index' })
    assert.equal(result.statusCode, 200)
    assert.equal(result.json().peers.devices.length, 1)
    assert.doesNotMatch(result.body, /PRIVATE KEY|private|AA22BB33/)
    const id = 'peer:' + peer + ':' + digest('session')
    assert.equal((await call('admin', 'runtime', { op: 'rename', id, title: 'wrong' })).statusCode, 400)
    assert.equal((await call('admin', 'devices', { op: 'revoke', id: peer, revision: 1 })).statusCode, 200)
    assert.equal(new Directory(home).view().devices.length, 0)
  } finally {
    await app.close()
  }
})

test('release snapshots keep the center identity and grants, excluding client and session cache', async (t) => {
  const { dir, home, admin } = fixture(t)
  writeFileSync(join(home, '.env'), 'ADMIN_KEY=' + admin)
  writeFileSync(join(home, 'platform.key'), randomBytes(32))
  writeFileSync(join(home, 'device-client.json'), 'not for backup')
  const legacy = await snapshot(dir, home, 'old')
  const d = new Directory(home)
  pair(d)
  d.cache.set(peer, {
    at: 1,
    visible: [project.id],
    sessions: [
      {
        id: token(),
        project: project.id,
        title: 'transient',
        updated: 42,
        agent: 'codex',
        archived: false,
        state: 'idle',
      },
    ],
  })
  const backup = await snapshot(dir, home, 'r15')
  const target = await restore(dir, backup)
  assert.equal(statSync(join(target, 'devices.json')).mode & 0o777, 0o600)
  assert.ok(!readFileSync(join(target, 'devices.json'), 'utf8').includes('transient'))
  assert.ok(!existsSync(join(target, 'device-client.json')))
  const after = new Directory(target)
  assert.ok(after.key.public === d.key.public)
  assert.deepEqual(after.view().devices[0].allowed, [project.id])
  assert.ok(!existsSync(join(await restore(dir, legacy), 'devices.json')))
})

test('device namespacing keeps same-named projects distinct with no start action on catalog rows', (t) => {
  const d = new Directory(fixture(t).home)
  pair(d)
  d.cache.set(peer, {
    at: 1,
    visible: [project.id],
    sessions: [
      {
        id: token(),
        project: project.id,
        title: '目录会话',
        updated: 42,
        agent: 'claude',
        archived: false,
        state: 'running',
      },
    ],
  })
  const index: RemoteIndex = {
    machines: [{ id: 'local', os: 'linux', name: '中心', roots: ['/work/portal'] }],
    sessions: [],
    peers: { ...d.view(), port: 43279 },
  }
  const data = { runtime: true, sessions: [] } as unknown as Snapshot
  const rows = entries(data, index)
  assert.equal(rows[0].state, 'offline')
  const prefs = { pins: [], collapsed: [], layout: 'projects' } as const
  const blocks = sections(rows, data, index, '全部', '', { ...prefs, pins: [], collapsed: [] })
  const projects = blocks.filter((b) => b.title === 'portal')
  assert.equal(projects.length, 2)
  assert.equal(projects.filter((p) => p.start).length, 1)
  assert.ok(!projects.find((p) => p.catalog)?.path)
})
