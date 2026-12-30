import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdirSync, existsSync, mkdtempSync, symlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { databasePath, nativeHome } from '../server/identity.ts'
import { canReuseModules, retainEncoder } from '../ops/install.ts'

test('Egri isolates the default state directory and rejects database symlinks', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'egri-state-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  assert.equal(nativeHome({}, base), join(base, '.egri-native'))
  assert.equal(nativeHome({ EGRI_NATIVE_HOME: base }), base)
  const file = join(base, 'egri.sqlite')
  assert.equal(databasePath(base), file)
  writeFileSync(join(base, 'private'), 'data')
  symlinkSync('private', file)
  assert.throws(() => databasePath(base), /普通文件/)
})

test('只有带相同完整性校验和路径的镜像可复用', () => {
  const lock = (host: string, hash: string) =>
    JSON.stringify({
      lockfileVersion: 3,
      name: 'egri',
      packages: {
        '': { name: 'egri' },
        pkg: { resolved: 'https://' + host + '/pkg.tgz', integrity: hash },
      },
    })
  const hash = 'sha512-' + 'a'.repeat(86) + '=='
  assert.ok(canReuseModules(lock('registry.npmmirror.com', hash), lock('registry.npmjs.org', hash)))
  assert.ok(!canReuseModules(lock('registry.npmmirror.com', ''), lock('registry.npmjs.org', '')))
  assert.ok(!canReuseModules(lock('untrusted', hash), lock('registry.npmjs.org', hash)))
})

test('Managed releases leave absent embeddings off and refuse invalid or linked assets', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'egri-index-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const old = join(base, 'old'),
    next = join(base, 'next')
  retainEncoder(old, next)
  assert.ok(!existsSync(next))
  const dir = join(old, 'data/bge-small-zh-v1.5')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'tokenizer.json')
  symlinkSync(import.meta.filename, file)
  assert.throws(() => retainEncoder(old, next), /无效/)
  rmSync(file)
  writeFileSync(file, 'invalid')
  assert.throws(() => retainEncoder(old, next), /校验失败/)
  assert.ok(!existsSync(next))
})
