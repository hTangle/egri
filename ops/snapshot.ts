import {
  copyFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  lstatSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from 'node:fs'
import { randomUUID, createHash } from 'node:crypto'
import { basename, join } from 'node:path'
import { parseEnv } from 'node:util'
import { backup, DatabaseSync } from 'node:sqlite'
import { createReadStream } from 'node:fs'
import { blockers } from '../server/release.ts'

import { databasePath } from '../server/identity.ts'
// A pre-R15 backup has no hub identity. Never copy a publisher's client profile.
function filesIn(dir: string) {
  const files = [basename(dbPath(dir)), '.env', 'platform.key']
  return existsSync(join(dir, 'devices.json')) ? [...files, 'devices.json'] : files
}
export const dbPath = databasePath
export function directory(path: string) {
  if (!lstatSync(path).isDirectory()) throw Error('目录不存在或为符号链接')
  return path
}
function regular(file: string) {
  const s = lstatSync(file)
  if (!s.isFile()) throw Error('拒绝非普通备份文件')
  return s
}
export function validName(s: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(s)) throw Error('无效的版本或备份名')
  return s
}
export function capacity(root: string, bytes: number) {
  const f = statfsSync(root)
  if (f.bavail * f.bsize < bytes + 256 * 1024 * 1024) throw Error('磁盘剩余空间不足，停止发布')
}
async function sha(file: string) {
  regular(file)
  const h = createHash('sha256')
  for await (const chunk of createReadStream(file)) h.update(chunk)
  return h.digest('hex')
}
function inspect<T>(home: string, fn: (db: DatabaseSync) => T) {
  const file = dbPath(home)
  regular(file)
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    db.exec('BEGIN')
    return fn(db)
  } finally {
    db.close()
  }
}
export const busy = (home: string) => inspect(home, (db) => blockers(db))
// The first preview-sharing release adds only this independent table.
// Rollback leaves its rows intact. Never skip a table by name alone.
const previewTable = `CREATE TABLE preview_shares(
        id TEXT PRIMARY KEY, digest TEXT NOT NULL UNIQUE, session TEXT NOT NULL, path TEXT NOT NULL,
        created INTEGER NOT NULL, expires INTEGER NOT NULL, bytes INTEGER NOT NULL, content TEXT NOT NULL)`
// The audit log is append-only from the application's perspective. Old releases
// leave it untouched. Approve exactly both tables and the retention trigger.
const auditObjects = new Map([
  [
    'assistant_audit',
    `CREATE TABLE assistant_audit(seq INTEGER PRIMARY KEY AUTOINCREMENT,time INTEGER NOT NULL,
        scope TEXT NOT NULL,actor TEXT NOT NULL,tool TEXT NOT NULL,resource TEXT NOT NULL,decision TEXT NOT NULL)`,
  ],
  ['assistant_audit_key', 'CREATE TABLE assistant_audit_key(id INTEGER PRIMARY KEY, salt TEXT NOT NULL)'],
  [
    'assistant_audit_limit',
    `CREATE TRIGGER assistant_audit_limit AFTER INSERT ON assistant_audit
        BEGIN DELETE FROM assistant_audit WHERE seq <= NEW.seq - 10000; END`,
  ],
])
// Disposable local index. The same triggers invalidate cached vectors on
// updates and deletes by an older binary after a rollback.
const topicObjects = new Map([
  ['topic_scope', 'CREATE INDEX topic_scope ON group_memory(bot,chat,scope,updated)'],
  [
    'topic_vectors',
    'CREATE TABLE topic_vectors(id TEXT PRIMARY KEY, updated INTEGER NOT NULL, model TEXT NOT NULL, vector BLOB NOT NULL)',
  ],
  [
    'topic_delete',
    'CREATE TRIGGER topic_delete AFTER DELETE ON group_memory BEGIN DELETE FROM topic_vectors WHERE id=old.id; END',
  ],
  [
    'topic_edit',
    'CREATE TRIGGER topic_edit AFTER UPDATE OF updated ON group_memory BEGIN DELETE FROM topic_vectors WHERE id=old.id; END',
  ],
])
const targetTable =
  'CREATE TABLE group_targets(bot TEXT NOT NULL, chat TEXT NOT NULL, scope TEXT NOT NULL, pin TEXT NOT NULL, origin TEXT NOT NULL, reply TEXT, created INTEGER NOT NULL, target TEXT, PRIMARY KEY(bot,chat,scope))'
const fingerprint = (rows: unknown[]) => createHash('sha256').update(JSON.stringify(rows)).digest('hex')
export const schema = (home: string) =>
  inspect(home, (db) => {
    const rows = db
      .prepare(
        "SELECT name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all()
    rows.sort((a, b) => String(a.name).localeCompare(String(b.name), 'en'))
    const withoutAudit = rows.filter((r) => auditObjects.get(String(r.name)) !== r.sql)
    const withoutTopics = rows.filter((r) => topicObjects.get(String(r.name)) !== r.sql)
    const withoutTargets = rows.filter((r) => r.name !== 'group_targets' || r.sql !== targetTable)
    const prior = rows.filter((r) => r.name !== 'preview_shares' || r.sql !== previewTable)
    return {
      full: fingerprint(rows),
      beforeTargets: withoutTargets.length === rows.length - 1 ? fingerprint(withoutTargets) : undefined,
      beforeTopics:
        withoutTopics.length === rows.length - topicObjects.size ? fingerprint(withoutTopics) : undefined,
      beforeAudit:
        withoutAudit.length === rows.length - auditObjects.size ? fingerprint(withoutAudit) : undefined,
      beforeSharing: prior.length === rows.length - 1 ? fingerprint(prior) : undefined,
    }
  })

export function compatibleSchema(
  from: ReturnType<typeof schema>,
  to: ReturnType<typeof schema>,
  action: 'deploy' | 'rollback',
) {
  if (from.full === to.full) return true
  const [older, newer] = action === 'deploy' ? [from, to] : [to, from]
  return (
    older.full === newer.beforeSharing ||
    older.full === newer.beforeAudit ||
    older.full === newer.beforeTopics ||
    older.full === newer.beforeTargets
  )
}

async function hashes(dir: string) {
  return Promise.all(filesIn(dir).map((file) => sha(join(dir, file))))
}
function checkData(dir: string) {
  const env = parseEnv(readFileSync(join(dir, '.env'), 'utf8'))
  const key = env.ADMIN_KEY
  if (!key || key.length < 32 || regular(join(dir, 'platform.key')).size !== 32)
    throw Error('备份缺少有效配置或平台密钥')
  inspect(dir, (db) => {
    const check = db.prepare('PRAGMA integrity_check').get()
    const admin = db
      .prepare("SELECT json_extract(json,'$.digest') digest FROM accounts WHERE id='admin'")
      .get()
    if (check?.integrity_check !== 'ok' || admin?.digest !== createHash('sha256').update(key).digest('hex'))
      throw Error('备份完整性或管理员配置不匹配')
  })
}
function copy(from: string, to: string, file: string) {
  regular(join(from, file))
  const dest = join(to, file)
  copyFileSync(join(from, file), dest)
  chmodSync(dest, 0o600)
}
function store(root: string) {
  const path = join(root, 'backups')
  mkdirSync(path, { recursive: true, mode: 0o700 })
  return directory(path)
}
export async function snapshot(root: string, home: string, release: string) {
  const parent = store(root)
  capacity(parent, regular(dbPath(home)).size * 2)
  const dir = mkdtempSync(join(parent, '.creating-'))
  const id = 'snapshot-' + Date.now() + '-' + randomUUID().slice(0, 8)
  try {
    for (const file of filesIn(home).slice(1)) copy(home, dir, file)
    // SQLite online backup includes committed WAL pages. Do not copy live WAL files.
    const db = new DatabaseSync(dbPath(home), { readOnly: true })
    try {
      await backup(db, join(dir, basename(dbPath(home))))
    } finally {
      db.close()
    }
    chmodSync(dbPath(dir), 0o600)
    const offline = new DatabaseSync(dbPath(dir))
    try {
      offline.exec('PRAGMA journal_mode=DELETE')
    } finally {
      offline.close()
    }
    checkData(dir)
    const sums = await hashes(dir)
    for (const [i, file] of filesIn(dir).entries()) {
      if (i && (await sha(join(home, file))) !== sums[i]) throw Error('备份期间配置有变更')
    }
    writeFileSync(
      join(dir, 'snapshot.json'),
      JSON.stringify({ release: validName(release), created: Date.now(), sums }),
      { mode: 0o600 },
    )
    renameSync(dir, join(parent, id))
    return id
  } finally {
    if (existsSync(dir)) rmSync(dir, { recursive: true })
  }
}
export async function verifySnapshot(root: string, id: string) {
  const dir = directory(join(store(root), validName(id)))
  if (['-wal', '-shm', '-journal'].some((s) => existsSync(dbPath(dir) + s)))
    throw Error('备份目录含未核对的日志文件')
  regular(join(dir, 'snapshot.json'))
  const meta = JSON.parse(readFileSync(join(dir, 'snapshot.json'), 'utf8'))
  if (JSON.stringify(meta.sums) !== JSON.stringify(await hashes(dir))) throw Error('备份校验失败')
  checkData(dir)
  return { dir, release: validName(meta.release), sums: meta.sums }
}
// Intentionally no live overwrite or startup. Old outbox and schedule rows can cause side effects.
export async function restore(root: string, id: string) {
  const source = await verifySnapshot(root, id)
  capacity(root, regular(dbPath(source.dir)).size)
  const dir = mkdtempSync(join(root, 'restore-'))
  try {
    for (const file of filesIn(source.dir)) copy(source.dir, dir, file)
    if (JSON.stringify(source.sums) !== JSON.stringify(await hashes(dir))) throw Error('恢复校验失败')
    checkData(dir)
    return dir
  } catch (e) {
    rmSync(dir, { recursive: true })
    throw e
  }
}
