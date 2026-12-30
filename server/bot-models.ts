import { z } from 'zod'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Member, RemoteCatalog } from '../shared.ts'
import { canSelectBotModel } from '../shared.ts'
import type { Hub, Model } from './hub.ts'
import { ensure, Problem } from './hub.ts'
import { validBotModel } from './model-id.ts'

async function serverModels(model: Model): Promise<RemoteCatalog> {
  const response = await fetch(model.url.replace(/\/$/, '') + '/models', {
    headers: model.token ? { Authorization: 'Bearer ' + model.token } : {},
    redirect: 'error',
    signal: AbortSignal.timeout(6500),
  })
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw Error()
  }
  const parts: Buffer[] = []
  let total = 0
  for await (const bytes of response.body) {
    total += bytes.length
    if (total > 4 * 1024 * 1024) throw Error()
    parts.push(Buffer.from(bytes))
  }
  const { data } = JSON.parse(Buffer.concat(parts).toString())
  if (!Array.isArray(data)) throw Error()
  const ids = new Set<string>()
  for (const row of data) if (typeof row?.id === 'string' && validBotModel(row.id)) ids.add(row.id)
  return { models: [...ids].map((id) => ({ id, efforts: [] })) }
}

export function registerBotModels(
  app: FastifyInstance,
  hub: Hub,
  account: (req: FastifyRequest) => Member,
) {
  const cache = new Map<string, { until: number; read: Promise<RemoteCatalog> }>()
  app.get(
    '/api/bot-models',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (req) => {
      const { backend, refresh } = z
        .object({ backend: z.enum(['personal', 'model', 'claude']), refresh: z.literal('1').optional() })
        .parse(req.query)
      const check = () => {
        const user = account(req)
        ensure(canSelectBotModel(user, backend), '无权查看智能体模型', 403)
        ensure(!hub.demo, '演示环境不读取模型目录')
      }
      check()
      if (backend === 'claude') {
        const list = hub.workers.bot?.models?.claude
        ensure(list, '咨询执行端未提供模型目录，请确认执行端已升级并在线', 409)
        return { models: list.filter((m) => validBotModel(m.id)) }
      }
      const load =
        backend === 'personal'
          ? hub.personal && hub.personalModels
          : hub.model && (() => serverModels(hub.model!))
      ensure(load, '当前后端未配置', 409)
      let item = cache.get(backend)
      if (!item || item.until <= Date.now() || (refresh && item.until !== Infinity)) {
        item = { until: Infinity, read: load() }
        cache.set(backend, item)
      }
      const entry = item
      const result = await entry.read.catch(() => {
        if (cache.get(backend) === entry) cache.delete(backend)
        throw new Problem('暂时无法读取模型目录，可刷新或填写模型 ID', 502)
      })
      if (entry.until === Infinity) entry.until = Date.now() + 60000
      check()
      return { models: result.models.filter((m) => validBotModel(m.id)) }
    },
  )
}
