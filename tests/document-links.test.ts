import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appFor } from '../server/app.ts'
import { Hub } from '../server/hub.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { Store, secret } from '../server/store.ts'
import { fileHref, fileRoute, projectLink } from '../src/project-links.ts'

test('编程对话中的项目链接保留会话、编码和段落，文档内引用相对所在目录解析', () => {
  const id = crypto.randomUUID(),
    directory = '/home/project'
  const link = (href: string, path?: string) =>
    projectLink(href, { id, directory, path }, 'http://egri:43277')
  for (const href of [
    'docs/v1.md',
    './docs/v1.md',
    '/docs/v1.md',
    directory + '/docs/v1.md',
    'file://' + directory + '/docs/v1.md',
    'http://egri:43277/docs/v1.md',
  ])
    assert.equal(link(href), fileHref(id, 'docs/v1.md'))
  assert.equal(link('../README.md', 'docs/v1.md'), fileHref(id, 'README.md'))
  assert.equal(link('#section', 'docs/v1.md'), fileHref(id, 'docs/v1.md', 'section'))
  const nested = link('src/说明%20A%23B.md#引用', 'docs/v1.md')!
  assert.deepEqual(fileRoute(nested.slice(1)), { id, path: 'docs/src/说明 A#B.md', anchor: '引用' })
  for (const url of [
    'https://example.org/docs/v1.md',
    '//external.example.org/v1.md',
    '/api/state',
    '/home/project2/x.md',
    'file:///etc/a.md',
    'file://external/docs/a.md',
    'javascript:alert(1)',
    '%ZZ.md',
    '../a.md',
    '%2e%2e/a.md',
    'docs/%00a.md',
  ])
    assert.equal(link(url), undefined)
  assert.equal(fileRoute('#file/-/%ZZ'), undefined)
  assert.equal(fileRoute('#remote/' + id), undefined)
})

test('旧文档地址公开部分只跳转，登录后按项目去重并复用文件读取权限', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'egri-docs-')))
  const roots = ['one', 'two'].map((name) => join(root, name))
  for (const dir of roots) mkdirSync(join(dir, 'docs'), { recursive: true })
  const store = new Store(':memory:', secret())
  const runtime = new Runtime(store, { roots, files: { claude: 'offline' } })
  const app = appFor(new Hub(store), { runtime })
  t.after(async () => {
    await app.close()
    store.db.close()
    rmSync(root, { recursive: true, force: true })
  })
  const spawn = (directory: string) =>
    (runtime.request({ op: 'spawn', id: 'local', agent: 'claude', directory }) as { id: string }).id
  const one = spawn(roots[0]),
    other = spawn(roots[0]),
    two = spawn(roots[1])
  const path = 'docs/示例 A.md'
  writeFileSync(join(roots[0], path), '# Private')
  for (const name of [path, 'docs/missing.md']) {
    const r = await app.inject('/' + encodeURI(name))
    assert.equal(r.statusCode, 302)
    assert.equal(r.headers.location, fileHref('-', name))
    assert.equal(r.headers['cache-control'], 'no-store')
    assert.doesNotMatch(r.body, /Private/)
  }
  for (const url of ['/docs/.hidden.md', '/docs/secret.md', '/docs/other.txt'])
    assert.equal((await app.inject(url)).statusCode, 404)
  const owner = store.ticket('admin')
  const member = store.accounts.put({ ...store.accounts.get('admin')!, id: 'other', role: 'member' })
  const subscribe = (file: string, token = owner) =>
    app.inject({
      url: '/api/runtime/file-events?' + new URLSearchParams({ id: one, path: file }),
      cookies: { egri_native: token },
    })
  assert.equal((await subscribe(path, '')).statusCode, 401)
  assert.equal((await subscribe(path, store.ticket(member.id))).statusCode, 403)
  assert.equal((await subscribe('docs/../outside.md')).statusCode, 403)
  assert.equal((await subscribe('docs/.env')).statusCode, 403)
  symlinkSync(roots[1], join(roots[0], 'alias'))
  assert.equal((await subscribe('alias/document.md')).statusCode, 403)
  const invoke = (payload: object, ticket = owner) =>
    app.inject({ url: '/api/runtime', method: 'POST', cookies: { egri_native: ticket }, payload })
  const find = { op: 'documentSessions', path }
  const file = { op: 'files', kind: 'file', id: one, path }
  for (const req of [find, file]) {
    assert.equal((await invoke(req, '')).statusCode, 401)
    assert.equal((await invoke(req, store.ticket(member.id))).statusCode, 403)
  }
  const matches = (await invoke(find)).json()
  assert.equal(matches.length, 1)
  assert.ok([one, other].includes(matches[0]))
  assert.equal((await invoke(file)).json().text, '# Private')
  const initial = (await invoke({ ...file, version: '' })).json()
  assert.equal(initial.text, '# Private')
  assert.ok(initial.version)
  const check = { ...file, version: initial.version }
  assert.deepEqual((await invoke(check)).json(), { version: initial.version })
  assert.equal((await invoke(check, store.ticket(member.id))).statusCode, 403)
  writeFileSync(join(roots[0], path), '# Updated')
  const changed = (await invoke(check)).json()
  assert.equal(changed.text, '# Updated')
  assert.notEqual(changed.version, initial.version)
  writeFileSync(join(roots[1], path), '# Two')
  const both = (await invoke(find)).json()
  assert.equal(both.length, 2)
  assert.ok(both.includes(two))
  assert.equal((await invoke({ ...file, id: two })).json().text, '# Two')
  symlinkSync(join(roots[0], path), join(roots[1], 'docs/link.md'))
  assert.deepEqual((await invoke({ ...find, path: 'docs/link.md' })).json(), [])
  assert.equal((await invoke({ ...file, id: two, path: 'docs/link.md' })).statusCode, 403)
  for (const bad of ['docs/../x.md', 'docs/.env.md', 'README.md', 'docs/read.txt'])
    assert.equal((await invoke({ ...find, path: bad })).statusCode, 400)
  roots.shift()
  assert.equal((await subscribe(path)).statusCode, 404)
  assert.equal((await invoke(check)).statusCode, 404)
  assert.deepEqual((await invoke(find)).json(), [two])
  assert.equal((await invoke(file)).statusCode, 404)
  await assert.rejects(async () => {
    await runtime.request(find, () => {
      throw Error('登录已过期')
    })
  }, /登录已过期/)
})

test('文件事件流仅通知变更，权限撤销关闭监听，断开后清理订阅', { timeout: 3500 }, async (t) => {
  const { watchPreview } = await import('../server/runtime/watch-preview.ts')
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'egri-watch-')))
  const path = join(root, 'file.md')
  writeFileSync(path, 'Private')
  let allowed = true
  const stream = watchPreview(root, 'file.md', () => {
    if (!allowed) throw Error('expired')
  })
  t.after(() => {
    stream.destroy()
    rmSync(root, { recursive: true, force: true })
  })
  const frames = stream[Symbol.asyncIterator]()
  assert.equal(String((await frames.next()).value), 'data: ready\n\n')
  writeFileSync(path, 'Another line')
  assert.equal(String((await frames.next()).value), 'data: changed\n\n')
  allowed = false
  const closed = new Promise((resolve) => stream.once('close', resolve))
  writeFileSync(path, 'New private content')
  await closed
  assert.ok(stream.destroyed)
})

test(
  '父目录移走、消失后重建时切换监听，旧文件不再触发，目录换成链接立即断开',
  { timeout: 6000 },
  async (t) => {
    const { renameSync } = await import('node:fs')
    const { setTimeout: wait } = await import('node:timers/promises')
    const { watchPreview } = await import('../server/runtime/watch-preview.ts')
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'egri-directory-')))
    const parent = join(root, 'docs', 'nested'),
      old = join(root, 'old')
    const path = join(parent, 'plan.md')
    mkdirSync(parent, { recursive: true })
    writeFileSync(path, 'old')
    const stream = watchPreview(parent, 'docs/nested/plan.md', () => {}, root)
    t.after(() => {
      stream.destroy()
      rmSync(root, { recursive: true, force: true })
    })
    let events = 0
    stream.on('data', (c) => {
      if (String(c).includes('changed')) events++
    })
    const check = async (changed: boolean) => {
      if (changed) {
        for (let i = 0; i < 80 && !events && !stream.destroyed; i++) await wait(20)
      } else await wait(350)
      assert.equal(events > 0, changed)
      events = 0
    }
    renameSync(join(root, 'docs'), old)
    await check(true)
    mkdirSync(parent, { recursive: true })
    writeFileSync(path, 'new')
    await check(true)
    writeFileSync(path, 'second')
    await check(true)
    writeFileSync(join(old, 'nested', 'plan.md'), 'obsolete')
    await check(false)
    renameSync(parent, join(root, 'prior'))
    symlinkSync(join(root, 'prior'), parent)
    for (let i = 0; i < 80 && !stream.destroyed; i++) await wait(20)
    assert.equal(stream.destroyed, true)
  },
)
