import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { blockers } from '../server/release.ts'
import { Store, secret } from '../server/store.ts'
import {
  compatibleSchema,
  schema,
  restore,
  snapshot,
  verifySnapshot,
  validName,
  dbPath,
  capacity,
} from '../ops/snapshot.ts'
import { canReuseModules, current, verify, manifest, retainAssets } from '../ops/install.ts'

test('旧标签页能跨多版加载延迟资源，仅继承最近 12 版清单中的文件，不覆盖新版', (t) => {
  const root = temp(t)
  let parent = ''
  for (let i = 1; i <= 14; i++) {
    const commit = i.toString(16).padStart(12, '0') + 'a'.repeat(28)
    const id = (i <= 7 ? 'previous-' : 'egri-') + commit.slice(0, 12)
    const folder = join(root, 'releases', id)
    const assets = ['Manage-' + i + '.js', 'existing.css']
    mkdirSync(join(folder, 'node_modules'), { recursive: true })
    mkdirSync(join(folder, 'dist/assets'), { recursive: true })
    for (const name of [...assets, 'unlisted.js'])
      writeFileSync(join(folder, 'dist/assets', name), String(i))
    writeFileSync(join(folder, 'release.json'), JSON.stringify({ format: 1, id, commit, parent, assets }))
    writeFileSync(join(folder, 'release.sha256'), manifest(folder))
    if (i === 7) assert.throws(() => verify(folder), /元数据/)
    parent = id
  }
  const dest = join(root, 'new')
  const dist = join(dest, 'dist/assets')
  mkdirSync(dist, { recursive: true })
  writeFileSync(join(dist, 'existing.css'), 'current')
  retainAssets(root, verify(join(root, 'releases', parent)), dest)
  assert.equal(readFileSync(join(dist, 'existing.css'), 'utf8'), 'current')
  assert.equal(readdirSync(dist).length, 13)
  for (let i = 3; i <= 14; i++)
    assert.equal(readFileSync(join(dist, 'Manage-' + i + '.js'), 'utf8'), String(i))
})

test('只有应用改名可复用原依赖，不能忽略依赖名、版本或校验值的变化', () => {
  const lock = (name: string) => ({
    name,
    lockfileVersion: 3,
    packages: {
      '': { name, dependencies: { tool: '1' } },
      'node_modules/tool': { name: 'tool', version: '1.0.0', integrity: 'original' },
    },
  })
  const old = JSON.stringify(lock('previous-workspace'))
  const next = lock('egri-workspace')
  assert.ok(canReuseModules(old, old))
  assert.ok(canReuseModules(old, JSON.stringify(next)))
  for (const field of ['name', 'version', 'integrity'] as const) {
    const changed = structuredClone(next)
    changed.packages['node_modules/tool'][field] = 'changed'
    assert.equal(canReuseModules(old, JSON.stringify(changed)), false)
  }
  next.packages[''].dependencies.tool = '2'
  assert.equal(canReuseModules(old, JSON.stringify(next)), false)
  assert.equal(canReuseModules(old, JSON.stringify({ ...lock('egri-workspace'), name: 'other' })), false)
  assert.equal(canReuseModules(old, JSON.stringify({ ...lock('other'), lockfileVersion: 2 })), false)
})

function temp(t: import('node:test').TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'egri-publish-test-'))
  t.after(() => rmSync(root, { recursive: true }))
  return root
}
test('发布为空闲校验汇总拦截项，不返回正文和标识，未知表结构拒绝放行', (t) => {
  const s = new Store(':memory:', secret())
  const db = s.db
  t.after(() => db.close())
  assert.throws(() => blockers(db), /no such table/)
  for (const name of [
    'runtime_sessions',
    'runtime_queues',
    'runtime_topic_inbox',
    'runtime_topic_cards',
    'runtime_private_tasks',
    'runtime_schedules',
    'feishu_inbox',
  ]) {
    db.exec('CREATE TABLE ' + name + ' (json TEXT)')
  }
  db.exec('CREATE TABLE runtime_approval_audit (decided INTEGER)')
  assert.deepEqual(blockers(db), {})
  const insert = (name: string, row: unknown) =>
    db.prepare('INSERT INTO ' + name + ' (json) VALUES(?)').run(JSON.stringify(row))
  const now = Date.now()
  insert('runtime_private_tasks', { result: 'done' })
  insert('runtime_schedules', { status: 'active', next: now + 120001 })
  insert('runtime_topic_cards', { result: 'approved' })
  assert.deepEqual(blockers(db, now), {})
  db.exec(
    "INSERT INTO feishu_outbox VALUES('private','{}');INSERT INTO runtime_approval_audit VALUES(NULL)",
  )
  insert('runtime_sessions', { thinking: true })
  insert('runtime_sessions', { pending: 1 })
  insert('runtime_schedules', { status: 'active', next: now + 120000 })
  insert('runtime_schedules', { history: [{ state: 'running' }] })
  for (const name of [
    'runtime_queues',
    'feishu_inbox',
    'runtime_topic_inbox',
    'runtime_topic_cards',
    'runtime_private_tasks',
  ])
    insert(name, { request: 'secret-content' })
  assert.deepEqual(blockers(db, now), {
    agents: 2,
    queue: 1,
    approvals: 1,
    dispatch: 1,
    cards: 1,
    inbox: 1,
    topics: 1,
    outbox: 1,
    schedules: 2,
  })
})

test('在线备份包含 WAL 已提交记录，独立恢复不覆盖新记录，密钥或备份被替换即拒绝', async (t) => {
  const root = temp(t),
    home = join(root, 'home')
  mkdirSync(home)
  const key = secret()
  writeFileSync(join(home, '.env'), 'ADMIN_KEY=' + key)
  writeFileSync(join(home, 'platform.key'), randomBytes(32))
  const s = new Store(dbPath(home), key)
  t.after(() => s.db.close())
  s.db.exec("PRAGMA journal_mode=WAL;INSERT INTO received VALUES('before',1)")
  const id = await snapshot(root, home, 'egri-one')
  const { dir } = await verifySnapshot(root, id)
  for (const f of ['egri.sqlite', '.env', 'platform.key', 'snapshot.json']) {
    assert.equal(statSync(join(dir, f)).mode & 0o077, 0)
  }
  assert.doesNotMatch(readFileSync(join(dir, 'snapshot.json'), 'utf8'), new RegExp(key))
  s.db.exec("INSERT INTO received VALUES('after',2)")
  const partial = await restore(root, id)
  const check = new DatabaseSync(dbPath(partial), { readOnly: true })
  try {
    assert.deepEqual(
      check
        .prepare('select id from received')
        .all()
        .map((r) => r.id),
      ['before'],
    )
    assert.equal(s.db.prepare('select count(*) n from received').get()?.n, 2)
  } finally {
    check.close()
  }
  writeFileSync(join(dir, 'platform.key'), randomBytes(32))
  await assert.rejects(restore(root, id), /校验失败/)
  await assert.rejects(restore(root, '../home'), /无效/)
  writeFileSync(join(home, '.env'), 'ADMIN_KEY=' + secret())
  await assert.rejects(snapshot(root, home, 'bad'), /不匹配/)
  assert.deepEqual(readdirSync(join(root, 'backups')), [id])
})

test('发布清单拒绝增删改、链接越界和不兼容格式，空间不足提前退出', (t) => {
  const root = temp(t)
  const commit = 'b'.repeat(40)
  const id = 'egri-' + commit.slice(0, 12)
  const folder = join(root, 'releases', id)
  mkdirSync(join(folder, 'node_modules'), { recursive: true })
  symlinkSync('releases/' + id, join(root, 'current'))
  assert.equal(current(root), folder)
  const meta = join(folder, 'release.json')
  const seal = () => writeFileSync(join(folder, 'release.sha256'), manifest(folder))
  writeFileSync(meta, JSON.stringify({ id, commit, format: 1 }))
  seal()
  assert.equal(verify(folder).commit, commit)
  writeFileSync(meta, JSON.stringify({ id, commit, format: 2 }))
  assert.throws(() => verify(folder), /清单/)
  seal()
  assert.throws(() => verify(folder), /元数据/)
  writeFileSync(join(folder, 'unexpected.ts'), '0')
  assert.throws(() => verify(folder), /清单/)
  symlinkSync(root, join(folder, 'escape'))
  assert.throws(() => manifest(folder), /非普通/)
  for (const value of ['..', '.', '../outside', 'a/b', '--x', 'bad\noption'])
    assert.throws(() => validName(value))
  assert.throws(() => capacity(root, Number.MAX_SAFE_INTEGER), /磁盘/)
})

test('发布只接受完整匹配的独立分享表增量，其他字段、索引或删表不放行', (t) => {
  const home = temp(t)
  const store = new Store(dbPath(home), secret())
  const { db } = store
  t.after(() => db.close())
  const next = schema(home)
  db.exec('DROP TABLE preview_shares')
  const prior = schema(home)
  assert.ok(compatibleSchema(prior, prior, 'deploy'))
  assert.ok(compatibleSchema(prior, next, 'deploy'))
  assert.ok(compatibleSchema(next, prior, 'rollback'))
  assert.ok(!compatibleSchema(next, prior, 'deploy'))
  assert.ok(!compatibleSchema(prior, next, 'rollback'))
  db.exec('CREATE TABLE preview_shares(id TEXT PRIMARY KEY)')
  assert.ok(!compatibleSchema(prior, schema(home), 'deploy'))
  db.exec('DROP TABLE preview_shares; CREATE INDEX changed ON received(time)')
  assert.ok(!compatibleSchema(schema(home), next, 'deploy'))
  assert.ok(!compatibleSchema(next, schema(home), 'rollback'))
})

test('only the exact standalone group target table is compatible in both directions', (t) => {
  const home = temp(t)
  const { db } = new Store(dbPath(home), secret())
  t.after(() => db.close())
  const next = schema(home)
  db.exec('DROP TABLE group_targets')
  const prior = schema(home)
  assert.ok(compatibleSchema(prior, next, 'deploy'))
  assert.ok(compatibleSchema(next, prior, 'rollback'))
  db.exec('CREATE TABLE group_targets(target TEXT)')
  assert.ok(!compatibleSchema(prior, schema(home), 'deploy'))
  assert.ok(!compatibleSchema(schema(home), prior, 'rollback'))
})

test('audit migration checks both tables and the exact trigger in both directions', (t) => {
  const home = temp(t)
  const { db } = new Store(dbPath(home), secret())
  t.after(() => db.close())
  const next = schema(home)
  db.exec('DROP TRIGGER assistant_audit_limit')
  const partial = schema(home)
  db.exec('CREATE TRIGGER assistant_audit_limit AFTER INSERT ON assistant_audit BEGIN SELECT 1; END')
  const changed = schema(home)
  db.exec('DROP TABLE assistant_audit; DROP TABLE assistant_audit_key')
  const old = schema(home)
  assert.ok(compatibleSchema(old, next, 'deploy'))
  assert.ok(compatibleSchema(next, old, 'rollback'))
  assert.ok(!compatibleSchema(next, old, 'deploy'))
  assert.ok(!compatibleSchema(old, next, 'rollback'))
  for (const bad of [partial, changed]) {
    assert.ok(!compatibleSchema(old, bad, 'deploy'))
    assert.ok(!compatibleSchema(bad, old, 'rollback'))
  }
  db.exec('CREATE INDEX unrelated ON received(time)')
  assert.ok(!compatibleSchema(schema(home), next, 'deploy'))
})

test('话题索引只接受完整的增量结构，升级回滚均校验触发器', (t) => {
  const home = temp(t)
  const { db } = new Store(dbPath(home), secret())
  t.after(() => db.close())
  const next = schema(home)
  db.exec('DROP TRIGGER topic_edit')
  const incomplete = schema(home)
  db.exec('CREATE TRIGGER topic_edit AFTER UPDATE OF updated ON group_memory BEGIN SELECT 1; END')
  const changed = schema(home)
  db.exec(
    'DROP TRIGGER topic_edit; DROP TRIGGER topic_delete; DROP INDEX topic_scope; DROP TABLE topic_vectors',
  )
  const old = schema(home)
  assert.ok(compatibleSchema(old, next, 'deploy'))
  assert.ok(compatibleSchema(next, old, 'rollback'))
  for (const bad of [changed, incomplete]) {
    assert.ok(!compatibleSchema(old, bad, 'deploy'))
    assert.ok(!compatibleSchema(bad, old, 'rollback'))
  }
})
