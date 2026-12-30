import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { pictureBytes, pictureLimits, type Member } from '../shared.ts'
import { ensure, type Hub } from './hub.ts'
import { normalizePicture } from './images.ts'
import { nativeOwner } from './runtime/http.ts'
import type { Runtime } from './runtime/manager.ts'

export function registerImages(
  app: FastifyInstance,
  hub: Hub,
  account: (req: FastifyRequest) => Member,
  runtime?: Runtime,
) {
  function check(req: FastifyRequest, session: string, upload = false) {
    const user = account(req)
    if (z.string().uuid().safeParse(session).success) {
      ensure(runtime && nativeOwner(user), '无权访问此会话', 403)
      const { session: s } = runtime.detail(session)
      if (upload) ensure(s.active, '请先恢复会话')
      return
    }
    const s = hub.get(user, session)
    if (upload) {
      const bot = s.bot && hub.store.bots.get(s.bot)
      ensure(
        !s.archived && !s.inbox && bot && (bot.backend === 'model' || bot.backend === 'personal'),
        '当前会话不支持上传图片',
      )
    }
  }
  const images = hub.store.images
  const count = z.number().int().min(1).max(pictureLimits.max)
  app.post('/api/image-settings', async (req) => {
    const user = account(req)
    ensure(
      !hub.demo && (runtime ? nativeOwner(user) : user.role === 'admin'),
      '仅管理员可调整图片上限',
      403,
    )
    const { limit, previous } = z.strictObject({ limit: count, previous: count }).parse(req.body)
    images.setLimit(limit, previous)
    hub.changed()
    return { ok: true }
  })
  app.post(
    '/api/images/:session',
    {
      bodyLimit: Math.ceil(pictureBytes / 3) * 4 + 128,
      config: { rateLimit: { max: () => Math.max(40, images.limit * 2), timeWindow: '1 minute' } },
    },
    async (req) => {
      const { session } = z.object({ session: z.string().max(64) }).parse(req.params)
      check(req, session, true)
      const { data } = z
        .strictObject({
          data: z
            .string()
            .min(1)
            .max(Math.ceil(pictureBytes / 3) * 4),
        })
        .parse(req.body)
      const picture = await normalizePicture(Buffer.from(data, 'base64'))
      check(req, session, true)
      return { id: images.put(session, picture) }
    },
  )
  app.get('/api/images/:session/:id', async (req, res) => {
    const { session, id } = z
      .object({ session: z.string().max(64), id: z.string().uuid() })
      .parse(req.params)
    check(req, session)
    const picture = images.get(session, id)
    return res.header('Cross-Origin-Resource-Policy', 'same-origin').type(picture.mime).send(picture.bytes)
  })
}
