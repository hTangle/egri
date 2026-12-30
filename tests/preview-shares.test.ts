import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { appFor } from '../server/app.ts'
import { Hub } from '../server/hub.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { Store, secret, hash } from '../server/store.ts'

test('只有所有者可以分享已读版本，访客只能获取单文件副本，链接可分别撤销和过期', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'egri-share-')))
  const store = new Store(':memory:', secret())
  const runtime = new Runtime(store, { roots: [root], files: { claude: 'offline' } })
  const app = appFor(new Hub(store), { runtime })
  t.after(async () => {
    await app.close()
    store.db.close()
    rmSync(root, { recursive: true, force: true })
  })
  const { id } = runtime.request({ op: 'spawn', agent: 'claude', id: 'local', directory: root }) as {
    id: string
  }
  const owner = store.ticket('admin')
  store.accounts.put({ ...store.accounts.get('admin')!, id: 'other', role: 'member' })
  const member = store.ticket('other')
  const path = 'private/原型.html'
  mkdirSync(join(root, 'private'))
  writeFileSync(join(root, path), '<p>v1</p>')
  symlinkSync(join(root, path), join(root, 'link.html'))
  const post = (url: string, payload: object, ticket = '') =>
    app.inject({ url, method: 'POST', payload, cookies: { egri_native: ticket } })
  const manage = (payload: object, ticket = owner) => post('/api/runtime/preview-shares', payload, ticket)
  const open = (token: string) => post('/api/preview-share', { token })
  const read = { op: 'files', kind: 'file', path, id, version: '' }
  const { version } = (await post('/api/runtime', read, owner)).json()
  const create = { op: 'create', path, id, version, ttl: 3600 }
  const list = { op: 'list', path, id }
  for (const action of [list, create]) {
    assert.equal((await manage(action, '')).statusCode, 401)
    assert.equal((await manage(action, member)).statusCode, 403)
  }
  for (const change of [{ ttl: 0 }, { ttl: 604801 }, { path: 'file.txt' }, { html: 'injected' }])
    assert.equal((await manage({ ...create, ...change })).statusCode, 400)
  for (const file of ['../x.html', 'link.html'])
    assert.equal((await manage({ ...create, path: file })).statusCode, 403)
  const result = await manage(create)
  assert.equal(result.statusCode, 200)
  const { created, links } = result.json()
  const token = created.token
  assert.equal(created.expires - links[0].created, 3600000)
  assert.equal(store.db.prepare('SELECT digest FROM preview_shares').get()!.digest, hash(token))
  assert.equal((await manage(list)).body.includes(token), false)
  assert.equal((await manage(list, token)).statusCode, 401)
  assert.equal((await post('/api/runtime', read, token)).statusCode, 401)
  assert.equal((await open(owner)).statusCode, 404)
  assert.equal((await open(secret())).statusCode, 404)
  assert.equal((await post('/api/preview-share', { token, path: 'other.html' })).statusCode, 400)
  assert.equal((await post('/api/preview-share', {}, owner)).statusCode, 400)
  const second = (await manage({ ...create, ttl: 604800 })).json().created
  writeFileSync(join(root, path), '<p>v2</p>')
  assert.equal((await manage(create)).statusCode, 409)
  const guest = await open(token)
  assert.equal(guest.headers['cache-control'], 'no-store')
  assert.equal(guest.headers['set-cookie'], undefined)
  assert.deepEqual(Object.keys(guest.json()).sort(), ['expires', 'html', 'name', 'remaining'])
  assert.equal(guest.json().name, '原型.html')
  assert.equal(guest.json().html, '<p>v1</p>')
  const revoke = { op: 'revoke', path, id, share: created.id }
  assert.equal((await manage(revoke, member)).statusCode, 403)
  await manage({ ...revoke, path: 'other.html' })
  assert.equal((await open(token)).statusCode, 200)
  assert.equal((await manage(revoke)).json().links.length, 1)
  assert.equal((await open(token)).statusCode, 404)
  assert.equal((await open(second.token)).statusCode, 200)
  store.db.prepare('UPDATE preview_shares SET expires=?').run(Date.now())
  assert.equal((await open(second.token)).statusCode, 404)
  store.cleanup()
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM preview_shares').get()!.n, 0)
  assert.deepEqual((await manage(list)).json(), { links: [] })
})
