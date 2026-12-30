import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { projectImage, prototypeFile, type RemoteFiles } from '../../shared.ts'
import { ensure } from '../hub.ts'
import { hash, secret, type Store } from '../store.ts'
import type { Runtime } from './manager.ts'

const scope = {
  id: z.uuid(),
  path: z
    .string()
    .min(1)
    .max(2048)
    .refine((path) => prototypeFile(path) || projectImage(path)),
}
const management = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('list'), ...scope }),
  z.strictObject({ op: z.literal('revoke'), ...scope, share: z.uuid() }),
  z.strictObject({
    op: z.literal('create'),
    ...scope,
    version: z.string().min(1).max(256),
    ttl: z.union([z.literal(3600), z.literal(86400), z.literal(604800)]),
  }),
])
const access = z.strictObject({ token: z.string().regex(/^[\w-]{43}$/) })

export function registerPreviewShares(
  app: FastifyInstance,
  runtime: Runtime,
  store: Store,
  owner: (req: FastifyRequest) => void,
) {
  const db = store.db
  const purge = db.prepare('DELETE FROM preview_shares WHERE expires<=?')
  app.post('/api/runtime/preview-shares', { bodyLimit: 16384 }, async (req) => {
    owner(req)
    const action = management.parse(req.body)
    const { id, path } = action
    let created
    if (action.op === 'create') {
      // Only the owner reads the live file. Pin the version they saw, never
      // resolve the path when a guest redeems a link.
      const file = (await runtime.request({ op: 'files', id, path, kind: 'file', version: '' }, () =>
        owner(req),
      )) as RemoteFiles
      owner(req)
      ensure(file.version === action.version, '文件已更新，请核对预览后重新分享', 409)
      ensure(prototypeFile(path) ? file.text !== undefined : file.image, '暂不支持分享此文件', 415)
      const content = file.image ?? file.text!
      const bytes = Buffer.byteLength(content)
      const now = Date.now()
      const share = randomUUID()
      const token = secret()
      const expires = now + action.ttl * 1000
      store.transaction(() => {
        ensure(db.prepare('SELECT 1 FROM runtime_sessions WHERE id=?').get(id), '会话已移除', 404)
        purge.run(now)
        const usage = db
          .prepare('SELECT count(*) AS n,coalesce(sum(bytes),0) AS size FROM preview_shares')
          .get()!
        ensure(
          Number(usage.n) < 64 && Number(usage.size) + bytes <= 128 * 1024 * 1024,
          '分享空间已满，请先撤销旧链接',
          409,
        )
        db.prepare(
          `INSERT INTO preview_shares(id,digest,session,path,created,expires,bytes,content)
          VALUES(?,?,?,?,?,?,?,?)`,
        ).run(share, hash(token), id, path, now, expires, bytes, content)
      })
      created = { id: share, token, expires }
    } else {
      purge.run(Date.now())
      if (action.op === 'revoke')
        db.prepare('DELETE FROM preview_shares WHERE id=? AND session=? AND path=?').run(
          action.share,
          id,
          path,
        )
    }
    const links = db
      .prepare(
        'SELECT id,created,expires FROM preview_shares WHERE session=? AND path=? ORDER BY created DESC',
      )
      .all(id, path)
    return { links, created }
  })
  // This endpoint neither accepts a login ticket nor returns any workspace metadata.
  app.post(
    '/api/preview-share',
    { bodyLimit: 512, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async (req) => {
      const { token } = access.parse(req.body)
      const row = db
        .prepare('SELECT path,expires,content FROM preview_shares WHERE digest=? AND expires>?')
        .get(hash(token), Date.now())
      ensure(row, '链接已过期、已撤销或不存在', 404)
      const name = basename(String(row.path))
      const expires = Number(row.expires)
      return {
        name,
        expires,
        remaining: expires - Date.now(),
        ...(projectImage(name) ? { image: row.content } : { html: row.content }),
      }
    },
  )
}
