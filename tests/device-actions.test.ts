import './fixtures/device.ts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { Store, Records, secret } from '../server/store.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { Hub } from '../server/hub.ts'
import { appFor } from '../server/app.ts'
import { Directory } from '../server/devices/directory.ts'
import { deviceExecutor } from '../server/devices/host.ts'
import { discover, type LocalProject } from '../server/devices/discover.ts'
import { digest } from '../server/devices/protocol.ts'
import { call, command, payload, type Action, type Payload } from '../server/devices/commands.ts'
import type { Prompt } from '../server/runtime/protocol.ts'
import { privateOpenCodeConfig, privateOpenCodeEnv } from '../server/runtime/private-opencode.ts'
import { cliQuestion, originalQuestion } from '../server/runtime/title.ts'

function fixture(t: TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'egri-actions-')))
  const store = new Store(join(home, 'egri.sqlite'), secret())
  const paths = ['alpha', 'beta', 'catalog'].map((v) => join(home, v))
  const dirs = new Records<{ id: string }>(store.db, 'chosen_projects')
  for (const id of paths) {
    mkdirSync(id)
    dirs.put({ id })
  }
  const calls: Prompt[] = [],
    decisions: boolean[] = []
  const runtime = new Runtime(store, {
    roots: paths,
    files: { claude: 'unused', codex: 'unused', opencode: 'unused' },
    run: async (_, prompt, out, signal) => {
      calls.push(prompt)
      out.delta('a', 'working')
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true })
        out.ask('tool', 'Bash', { command: 'pwd' }, (ok) => {
          decisions.push(ok)
          out.finish('a', 'done')
          resolve()
        })
      })
      return undefined
    },
  })
  t.after(async () => {
    await runtime.shutdown()
    store.db.close()
    rmSync(home, { recursive: true, force: true })
  })
  const seed = secret()
  const items = discover(home, seed).projects
  const projects: LocalProject[] = paths.map((path, i) => ({
    ...items.find((v) => v.path === path)!,
    access: i === 0 ? 'execute' : i === 1 ? 'view' : undefined,
  }))
  const profile = { seed, projects, center: 'local', key: { public: 'test' } }
  const ids = projects.map((p) => p.id)
  const link = (revision = 1, allowed = ids) => {
    const handler = deviceExecutor(home, store, runtime, profile, allowed, revision)
    function send(action: Action, project = ids[0], active = true, rev = revision) {
      const messages: Payload[] = []
      const off = handler.perform(
        call.parse({ type: 'call', key: randomUUID(), action, project, revision: rev }),
        (m) => messages.push(payload.parse(m)),
        () => active,
      )
      off?.()
      return messages[0]
    }
    return { send, revoke: handler.revoke }
  }
  const watch = (session: string, project = ids[0]) => {
    const v = link().send({ op: 'watch', session }, project)
    assert.ok(v.kind === 'snapshot')
    return v.data
  }
  return { home, store, runtime, projects, ids, seed, calls, decisions, link, watch }
}
const task = () => ({ op: 'send', job: randomUUID(), agent: 'claude', text: 'isolated request' }) as const

test('lost receipt, reconnect, stale decisions and post-completion replay all preserve one invocation', async (t) => {
  const f = fixture(t),
    a = task(),
    c = f.link()
  assert.throws(() => c.send(a, f.ids[0], false))
  const first = c.send(a)
  assert.ok(first.kind === 'accepted')
  const { session } = first
  const next = f.link(2)
  assert.deepEqual(next.send(a), { ...first, repeated: true })
  assert.throws(() => next.send({ ...a, text: 'changed' }), /编号/)
  assert.throws(() => next.send(task()), /执行其他/)
  const detail = f.watch(session)
  assert.equal(detail.live[0].text, 'working')
  assert.ok(detail.turn && detail.writable)
  const d = {
    op: 'decide',
    session,
    request: detail.approvals[0].id,
    turn: detail.turn,
    allow: true,
  } as const
  assert.throws(() => next.send(d, f.ids[0], true, 1))
  assert.throws(() => next.send({ ...d, turn: randomUUID() }))
  assert.throws(() => next.send({ ...d, request: randomUUID() }))
  assert.throws(() => f.link(3, []).send(d))
  assert.throws(() => next.send(d, f.ids[1]))
  assert.equal(f.decisions.length, 0)
  next.send(d)
  assert.throws(() => next.send(d))
  await tick()
  assert.deepEqual(f.decisions, [true])
  assert.ok(f.watch(session).rows.some((v) => v.text === 'done'))
  assert.deepEqual(f.link(3).send(a), { ...first, repeated: true })
  assert.equal(f.calls.length, 1)
  assert.equal(f.store.db.prepare('select count(*) n from device_receipts').get()?.n, 1)
  assert.equal(
    f.store.db
      .prepare("select count(*) n from runtime_messages where json_extract(json,'$.role')='user'")
      .get()?.n,
    1,
  )
})

test('Mac enforces project ACLs, alias, inode, pagination, redaction and view-only grants', (t) => {
  const f = fixture(t),
    c = f.link()
  const { id } = f.runtime.request({
    op: 'spawn',
    id: 'local',
    agent: 'claude',
    directory: f.projects[1].path,
  }) as { id: string }
  const insert = f.store.db.prepare('INSERT INTO runtime_messages(session,json) VALUES(?,?)')
  for (let i = 0; i < 65; i++)
    insert.run(
      id,
      JSON.stringify({
        id: randomUUID(),
        role: 'agent',
        text: i === 63 ? 'password=HIDDEN' : 'row ' + i,
        time: i,
      }),
    )
  const session = discover(f.home, f.seed, f.projects, f.ids).sessions[0].id
  assert.throws(() => c.send({ op: 'watch', session }))
  assert.throws(() => c.send({ op: 'watch', session }, f.ids[2]))
  assert.throws(() => c.send({ ...task(), session }, f.ids[1]))
  assert.throws(() => c.send(task(), f.ids[2]))
  const data = f.watch(session, f.ids[1])
  assert.ok(!data.writable && data.before)
  assert.equal(data.rows.length, 60)
  assert.doesNotMatch(JSON.stringify(data), /HIDDEN/)
  const older = c.send({ op: 'older', session, before: data.before }, f.ids[1])
  assert.ok(older.kind === 'older')
  assert.equal(older.data.rows.length, 5)
  assert.equal(older.data.rows[0].text, 'row 0')
  const path = f.projects[1].path
  renameSync(path, path + '-old')
  mkdirSync(path)
  assert.throws(() => f.watch(session, f.ids[1]))
  assert.equal(f.calls.length, 0)
})

test('device prompts pin all adapters, cannot escalate, only removal of their own project interrupts them', async (t) => {
  const f = fixture(t),
    c = f.link()
  assert.throws(() => command.parse({ ...task(), permission: 'full-access' }))
  assert.throws(() => command.parse({ ...task(), directory: '/' }))
  assert.throws(() => command.parse({ ...task(), model: 'other' }))
  assert.throws(() => c.send({ ...task(), text: '/compact' }))
  for (const agent of ['claude', 'codex', 'opencode'] as const) {
    const v = c.send({ ...task(), agent })
    assert.ok(v.kind === 'accepted')
    const prompt = f.calls.at(-1)!
    assert.equal(prompt.permission, 'default')
    assert.equal(prompt.agent, agent)
    assert.equal(prompt.schedule, undefined)
    assert.equal(prompt.model, (agent === 'opencode' ? 'gateway/' : '') + 'example/device-model')
    assert.equal(!!prompt.codexGateway, agent === 'codex')
    assert.equal(originalQuestion(cliQuestion(prompt)), prompt.text)
    assert.doesNotMatch(cliQuestion(prompt), /私聊/)
    c.revoke([f.ids[1]])
    assert.ok(f.watch(v.session).turn)
    c.revoke([f.ids[0]])
    await tick()
    assert.equal(f.watch(v.session).running, false)
  }
  assert.ok(!f.decisions.includes(true))
})

test('local runs cannot be approved remotely and elevated sessions cannot be continued', async (t) => {
  const f = fixture(t)
  const { id } = f.runtime.request({
    op: 'spawn',
    id: 'local',
    agent: 'claude',
    directory: f.projects[0].path,
  }) as { id: string }
  f.runtime.request({ op: 'send', id, text: 'local only' })
  const session = discover(f.home, f.seed, f.projects, f.ids).sessions[0].id
  const detail = f.watch(session)
  assert.equal(detail.turn, undefined)
  assert.deepEqual(detail.approvals, [])
  assert.throws(() => f.link().send({ op: 'abort', session, turn: randomUUID() }))
  f.link().revoke(f.ids)
  assert.ok(f.watch(session).running)
  f.runtime.request({ op: 'action', id, action: 'abort' })
  await tick()
  f.store.db
    .prepare(
      "UPDATE runtime_sessions SET json=json_set(json,'$.permission','full-access','$.model',?) WHERE id=?",
    )
    .run('example/device-model', id)
  assert.throws(() => f.link().send({ ...task(), session }), /默认权限/)
  assert.equal(f.calls.length, 1)
})

test('public HTTP, reverse proxy and foreign origin cannot read, grant or execute across devices', async (t) => {
  const f = fixture(t)
  const directory = new Directory(f.home)
  const id = randomUUID()
  const peer = digest('test')
  const project = f.ids[0]
  directory.pending.set(id, {
    id,
    peer,
    code: 'ABCDE123',
    expires: Date.now() + 10000,
    finish() {},
    meta: {
      name: 'Mac',
      os: 'darwin',
      agents: ['claude'],
      projects: [{ name: 'alpha', id: project, access: 'execute' }],
    },
  })
  const app = appFor(new Hub(f.store), { runtime: f.runtime, devices: { directory, port: 43279 } })
  const cookies = { egri_native: f.store.ticket('admin') }
  try {
    for (const headers of [
      { host: 'egri.test' },
      { host: 'localhost', 'x-forwarded-for': '192.0.2.1' },
      { host: 'localhost', origin: 'http://foreign.test' },
    ]) {
      const post = (url: string, body: object) =>
        app.inject({ method: 'POST', url, headers, cookies, payload: body })
      assert.equal(
        (await post('/api/devices', { op: 'approve', request: id, projects: [project], code: 'ABCDE123' }))
          .statusCode,
        403,
      )
      assert.equal((await post('/api/devices/action', {})).statusCode, 403)
      assert.equal(
        (await app.inject({ method: 'GET', url: '/api/devices/stream', headers, cookies })).statusCode,
        403,
      )
    }
    assert.equal(directory.view().devices.length, 0)
  } finally {
    await app.close()
  }
})

test('a fresh runtime resolves a committed receipt after an interrupted task without a second launch', async (t) => {
  const f = fixture(t)
  const a = task()
  const original = f.link().send(a)
  assert.ok(original.kind === 'accepted')
  await f.runtime.shutdown()
  const other = new Store(join(f.home, 'egri.sqlite'), secret())
  let starts = 0
  const runtime = new Runtime(other, {
    roots: [f.projects[0].path],
    files: { claude: 'unused' },
    run: async () => {
      starts++
      return undefined
    },
  })
  try {
    const handler = deviceExecutor(
      f.home,
      other,
      runtime,
      { seed: f.seed, projects: f.projects, key: { public: 'test' }, center: 'local' },
      f.ids,
      1,
    )
    const messages: Payload[] = []
    handler.perform(
      { type: 'call', key: randomUUID(), revision: 1, project: f.ids[0], action: a },
      (m) => messages.push(m),
      () => true,
    )
    assert.deepEqual(messages, [{ ...original, repeated: true }])
    assert.equal(starts, 0)
  } finally {
    await runtime.shutdown()
    other.db.close()
  }
})

test('OpenCode device execution declares just the approved loopback model and preserves project denials', () => {
  const model = 'example/device-model'
  const id = 'gateway/' + model
  const deny = { action: 'shell', resource: 'git push *', effect: 'deny' }
  const project = [
    {
      type: 'document',
      info: { permissions: [{ action: 'shell', resource: '*', effect: 'allow' }, deny] },
    },
  ]
  const config = JSON.parse(privateOpenCodeConfig(project, id, false, true))
  assert.equal(config.model, id)
  assert.deepEqual(Object.keys(config.providers), ['gateway'])
  assert.deepEqual(Object.keys(config.providers.gateway.models), [model])
  assert.equal(config.providers.gateway.settings.baseURL, 'http://127.0.0.1:3425/v1')
  assert.equal(config.agents.title.disabled, true)
  assert.equal(config.agents.title.model, id)
  assert.deepEqual(
    config.permissions.slice(0, 3).map((v: { effect: string }) => v.effect),
    ['ask', 'ask', 'ask'],
  )
  assert.deepEqual(config.permissions.at(-1), deny)
  assert.throws(() => privateOpenCodeConfig(project, id), /missing gateway/)
  assert.throws(
    () => privateOpenCodeConfig(project, 'gateway/other', false, true),
    /unexpected device model/,
  )
  assert.throws(() => privateOpenCodeConfig(project, id, true, true), /unexpected device model/)
  const provider = (baseURL: string) => [
    {
      type: 'document',
      info: { providers: { gateway: { settings: { baseURL, apiKey: 'fake-marker' } } } },
    },
  ]
  assert.doesNotMatch(
    privateOpenCodeConfig(provider('http://127.0.0.1:3425/v1/'), id, false, true),
    /fake-marker/,
  )
  assert.throws(
    () => privateOpenCodeConfig(provider('https://other.invalid/v1'), id, false, true),
    /unexpected gateway/,
  )
})

test('OpenCode device preflight uses standalone config and never replaces inline settings', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'egri-actions-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const file = join(cwd, 'opencode')
  writeFileSync(file, '#!/bin/sh\n[ "$*" = "debug config --standalone" ] || exit 1\necho "[]"\n', {
    mode: 0o700,
  })
  const model = 'gateway/example/device-model'
  const preflight = (env: NodeJS.ProcessEnv) =>
    privateOpenCodeEnv(file, cwd, env, model, new AbortController().signal, false, true)
  const original = { HOME: cwd }
  const next = await preflight(original)
  assert.equal(JSON.parse(next.OPENCODE_CONFIG_CONTENT).model, model)
  assert.deepEqual(original, { HOME: cwd })
  await assert.rejects(preflight(next), /inline config/)
})
