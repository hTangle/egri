import { registerTerminals } from './terminal.ts'
import { PassThrough } from 'node:stream'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { Member } from '../../shared.ts'
import { ensure } from '../hub.ts'
import type { Runtime } from './manager.ts'
import { hash } from '../store.ts'
import type { Store } from '../store.ts'
import { legacyDocument } from './repository.ts'
import { watchPreview } from './watch-preview.ts'
import { change, type Directory } from '../devices/directory.ts'
import { deviceRoutes, protectedRequest } from '../devices/routes.ts'

export function nativeOwner(user: Member) {
  return user.enabled && user.id === 'admin' && user.role === 'admin'
}

export function registerRuntime(
  app: FastifyInstance,
  runtime: Runtime,
  account: (req: FastifyRequest) => Member,
  store: Store,
  devices?: { directory: Directory; port: number },
) {
  const allowed = (req: FastifyRequest) => ensure(nativeOwner(account(req)), '仅限本机管理员', 403)
  // Only a fixed bootstrap is served here. No session or project content is
  // available by URL. The parent passes a single authorized file after load.
  app.get('/api/runtime/prototype-frame', async (_req, res) =>
    res
      .header(
        'Content-Security-Policy',
        "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'",
      )
      .header(
        'Permissions-Policy',
        'camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=()',
      )
      .header('X-DNS-Prefetch-Control', 'off')
      .type('text/html; charset=utf-8').send(`<!doctype html><meta charset="utf-8"><script>
    if (parent !== window) addEventListener('message', function receive(e) {
      if(e.source!==parent || e.origin!==location.origin || typeof e.data!=='string')return;
      removeEventListener('message', receive);
      document.open();
      document.write(e.data);
      document.close();
    })
    </script>`),
  )
  // No project lookup on this public route, including for missing documents.
  // The workbench resolves the link only after owner authentication.
  app.get<{ Params: { '*': string } }>('/docs/*', async (req, res) => {
    const path = 'docs/' + req.params['*']
    if (!legacyDocument(path)) return res.callNotFound()
    return res.header('Cache-Control', 'no-store').redirect('/#file/-/' + encodeURIComponent(path))
  })
  // A queued message must not retain the HTTP request, body or raw cookie.
  const guardFor = (digest: string) => () => {
    const user = store.ticketOwner(digest)
    ensure(user?.enabled, '登录已过期，请重新确认队列', 401)
    ensure(nativeOwner(user), '仅限本机管理员', 403)
  }
  app.addHook('onReady', async () => {
    runtime.resumeInterrupted()
  })
  registerTerminals(app, runtime, allowed, guardFor)
  if (devices) {
    deviceRoutes(app, devices.directory, allowed)
    app.post('/api/devices', async (req) => {
      allowed(req)
      const input = change.parse(req.body)
      if (input.op === 'approve' || input.op === 'scope') {
        const record =
          input.op === 'approve'
            ? devices.directory.pending.get(input.request)?.meta
            : devices.directory.grant(input.id)
        if (record?.projects.some((p) => p.access && input.projects.includes(p.id))) protectedRequest(req)
      }
      devices.directory.apply(input)
      return { ok: true }
    })
  }
  app.post('/api/runtime', async (req) => {
    allowed(req)
    const ticket = hash(req.cookies.egri_native ?? '')
    const result = await runtime.request(req.body, Object.assign(guardFor(ticket), { ticket }))
    if (devices && (req.body as { op: string }).op === 'index') {
      allowed(req)
      return { ...result, peers: { ...devices.directory.view(), port: devices.port } }
    }
    return result
  })
  app.post(
    '/api/runtime/files',
    { bodyLimit: 17 * 1024 * 1024, onRequest: async (req) => allowed(req) },
    async (req) => {
      allowed(req)
      const input = z
        .object({ op: z.literal('send'), documents: z.array(z.unknown()).min(1) })
        .passthrough()
        .parse(req.body)
      return runtime.request(input, guardFor(hash(req.cookies.egri_native ?? '')))
    },
  )
  app.get('/api/runtime/file-events', async (req, res) => {
    allowed(req)
    const { id, path } = z
      .object({ id: z.string().uuid(), path: z.string().min(1).max(2048) })
      .parse(req.query)
    const target = await runtime.previewTarget(id, path)
    const guard = () => {
      allowed(req)
      target.check()
    }
    guard()
    if (res.raw.destroyed) return
    const stream = watchPreview(target.parent, path, guard, target.root)
    res.raw.once('close', () => stream.destroy())
    return res.header('Content-Type', 'text/event-stream').header('X-Accel-Buffering', 'no').send(stream)
  })
  app.get('/api/runtime/events', async (req, res) => {
    allowed(req)
    const { id } = z.object({ id: z.string().uuid() }).parse(req.query)
    const body = new PassThrough({ highWaterMark: 1024 * 1024 })
    function write(data: string) {
      try {
        allowed(req)
      } catch {
        body.destroy()
        return
      }
      // A stalled browser reconnects and reads the latest authorized snapshot.
      if (!body.write(data + '\n\n')) body.destroy()
    }
    const unsubscribe = runtime.subscribe(id, (m) => {
      if (m?.role === 'agent' || m?.role === 'tool') write('data: ' + JSON.stringify({ message: m }))
      else write('data: refresh')
    })
    const heartbeat = setInterval(() => write(': heartbeat'), 10000)
    body.once('close', () => {
      clearInterval(heartbeat)
      unsubscribe()
    })
    res.raw.once('close', () => body.destroy())
    write(': connected')
    return res.header('Content-Type', 'text/event-stream').header('X-Accel-Buffering', 'no').send(body)
  })
  app.addHook('onClose', () => runtime.shutdown())
}
