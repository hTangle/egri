import { z } from 'zod'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Member } from '../shared.ts'
import { ensure, type Hub } from './hub.ts'
import { nativeOwner } from './runtime/http.ts'
import type { Runtime } from './runtime/manager.ts'
import { hash } from './store.ts'

const scope = z.string().min(1).max(64)
const number = z.int().nonnegative().max(1e12)
const limits = z.strictObject({
  daily: number,
  tokens: number,
  burst: number,
  usd: z.number().nonnegative().max(1e9),
  paused: z.boolean(),
})
const query = z.string().max(160).optional()
export function registerOperations(
  app: FastifyInstance,
  hub: Hub,
  runtime: Runtime,
  account: (req: FastifyRequest) => Member,
) {
  const { ledger, db } = hub.store
  function owner(req: FastifyRequest) {
    ensure(nativeOwner(account(req)), '仅工作台所有者可查看调用', 403)
  }
  const version = (s: string) => hash(JSON.stringify([s, ledger.budget(s)]))
  app.get('/api/assistant/audit', async (req, reply) => {
    owner(req)
    reply.header('Cache-Control', 'no-store')
    const { before } = z
      .strictObject({ before: z.coerce.number().int().positive().optional() })
      .parse(req.query)
    return db
      .prepare('SELECT * FROM assistant_audit WHERE seq < ? ORDER BY seq DESC LIMIT 100')
      .all(before ?? Number.MAX_SAFE_INTEGER)
  })
  app.get('/api/calls', async (req) => {
    owner(req)
    const a = z.object({ scope, model: query, source: query, session: query }).parse(req.query)
    return { ...ledger.report(a.scope, a.source, a.model, a.session), version: version(a.scope) }
  })
  app.post('/api/calls', async (req) => {
    owner(req)
    const a = z
      .discriminatedUnion('op', [
        z.strictObject({ op: z.literal('limits'), scope, limits, version: z.string() }),
        z.strictObject({ op: z.literal('stop'), id: z.string().uuid() }),
      ])
      .parse(req.body)
    if (a.op === 'limits') {
      ensure(a.scope === '*' || a.scope === 'dev' || hub.store.bots.get(a.scope), '找不到智能体', 404)
      ensure(a.version === version(a.scope), '限制已更改，请刷新', 409)
      ledger.configure(a.scope, a.limits)
    } else {
      const row = db.prepare("SELECT * FROM calls WHERE id=? AND state='running'").get(a.id)
      ensure(row, '任务已结束', 409)
      if (row.source === '回复起草' || row.source === '飞书代码问答')
        hub.controllers.get(String(row.job))?.abort()
      else if (row.source === '群主动参与') hub.groups.cancel(String(row.scope))
      else if (row.scope === 'dev' && row.source !== '独立执行端') {
        await runtime.request({ op: 'action', id: row.session, action: 'abort' })
      } else {
        const s = hub.store.sessions.get(String(row.session))
        ensure(s?.job === row.job, '任务已变化，请刷新', 409)
        hub.stop(s)
      }
    }
    return { ok: true }
  })
}
