import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  readdirSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { requestDrain, requestStop } from '../server/release.ts'
import { activate, current, prepare, verify } from './install.ts'
import { freePort, start, ready, disposeDrill, pid, stop, type Site } from './service.ts'
import { capacity, dbPath, restore, snapshot, verifySnapshot } from './snapshot.ts'

function sql(home: string, query: string) {
  const db = new DatabaseSync(dbPath(home))
  try {
    return db.prepare(query).all()
  } finally {
    db.close()
  }
}
export async function drill(source: string, bundle: string, commit: string) {
  const base = verify(source)
  const port = await freePort()
  const root = mkdtempSync(join(tmpdir(), 'egri-drill-'))
  const home = join(root, 'state')
  const unit = 'egri-drill-' + randomBytes(6).toString('hex') + '.service'
  const site: Site = { root, home, port, unit, drill: true }
  let reject = ''
  const gateway = createServer(async (req, res) => {
    try {
      if (basename(current(root)) === reject) {
        res.writeHead(503).end()
        return
      }
      const upstream = await fetch('http://127.0.0.1:' + port + (req.url === '/' ? '/' : '/health'))
      res.writeHead(upstream.status).end(await upstream.text())
    } catch {
      res.writeHead(502).end()
    }
  })
  try {
    capacity(root, 3 * 1024 ** 3)
    mkdirSync(join(root, 'releases'))
    const old = join(root, 'releases', base.id)
    execFileSync('cp', ['-a', '--reflink=auto', source, old])
    symlinkSync('releases/' + base.id, join(root, 'current'))
    mkdirSync(home, { mode: 0o700 })
    writeFileSync(join(home, 'platform.key'), randomBytes(32), { mode: 0o600 })
    await start(site, old)
    gateway.listen(0, '127.0.0.1')
    await once(gateway, 'listening')
    const address = gateway.address()
    assert(address && typeof address !== 'string')
    site.publicOrigin = 'http://127.0.0.1:' + address.port
    const next = await prepare(site, bundle, commit)
    assert.equal(basename(dbPath(home)), 'egri.sqlite')
    const original = pid(site)
    const file = join(next, 'dist/index.html')
    const originalIndex = readFileSync(file)
    writeFileSync(file, 'damaged')
    await assert.rejects(activate(site, next, 'deploy'), /清单校验失败/)
    writeFileSync(file, originalIndex)
    assert.throws(() => capacity(root, Number.MAX_SAFE_INTEGER), /磁盘/)
    sql(home, "INSERT INTO runtime_queues VALUES('probe','{}')")
    await assert.rejects(activate(site, next, 'deploy'), /queue/)
    assert.equal(pid(site), original)
    sql(home, "DELETE FROM runtime_queues WHERE id='probe'")
    console.log('PASS 清单损坏、空间不足和排队拦截，原进程未变')
    sql(home, "INSERT INTO received VALUES('before',strftime('%s','now')*1000)")
    const copy = await snapshot(root, home, base.id)
    const recovered = await restore(root, copy)
    assert.equal(sql(recovered, "SELECT * FROM received WHERE id='before'").length, 1)
    writeFileSync(join(root, 'backups', copy, 'platform.key'), randomBytes(32))
    await assert.rejects(verifySnapshot(root, copy), /校验失败/)
    console.log('PASS 在线备份、独立恢复、数据核对和损坏检测')
    await activate(site, next, 'deploy')
    assert.equal(current(root), next)
    assert.equal(basename(dbPath(home)), 'egri.sqlite')
    assert.equal(sql(home, "SELECT 1 FROM sqlite_schema WHERE name='egri_images'").length, 1)
    assert.equal(sql(home, "SELECT * FROM received WHERE id='before'").length, 1)
    sql(home, "INSERT INTO received VALUES('after',strftime('%s','now')*1000)")
    sql(
      home,
      "INSERT INTO preview_shares(id,digest,session,path,created,expires,bytes,content) VALUES('drill','not-a-token','probe','test.html',0,(strftime('%s','now')+3600)*1000,4,'test')",
    )
    const upgraded = pid(site)
    await activate(site, next, 'deploy')
    assert.equal(pid(site), upgraded)
    sql(home, "INSERT INTO feishu_outbox VALUES('guard','{}')")
    await assert.rejects(requestDrain(home), /未允许/)
    await assert.rejects(requestStop(home), /未允许/)
    sql(home, "DELETE FROM feishu_outbox WHERE id='guard'")
    await requestDrain(home)
    assert.equal(pid(site), upgraded)
    await activate(site, old, 'rollback')
    assert.equal(current(root), old)
    assert.equal(basename(dbPath(home)), 'egri.sqlite')
    assert.equal(sql(home, "SELECT id FROM preview_shares WHERE id='drill' AND content='test'").length, 1)
    console.log('PASS 升级、重复发布、停机前拦截、手动回滚及独立分享表保留')
    reject = basename(next)
    await assert.rejects(activate(site, next, 'deploy'), /健康检查失败/)
    assert.equal(current(root), old)
    assert.equal(basename(dbPath(home)), 'egri.sqlite')
    await ready(site, old)
    assert.equal(sql(home, "SELECT id FROM received WHERE id IN ('before','after')").length, 2)
    assert.equal(readdirSync(join(root, 'backups')).length, 4)
    console.log('PASS 入口 503 自动回退，升级前后数据均保留')
    reject = ''
    await activate(site, next, 'deploy')
    await stop(site, next, pid(site))
    await activate(site, old, 'rollback')
    await ready(site, old)
    assert.equal(sql(home, "SELECT id FROM received WHERE id IN ('before','after')").length, 2)
    console.log('PASS 停服状态下回滚并恢复访问')
  } finally {
    gateway.closeAllConnections()
    gateway.close()
    disposeDrill(site)
    assert.equal(pid(site), 0)
    rmSync(root, { recursive: true })
    assert(!existsSync(root))
    console.log('演练服务及目录已清理', unit)
  }
}
