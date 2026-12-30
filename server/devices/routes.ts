import type { FastifyInstance, FastifyRequest } from 'fastify'
import { PassThrough } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { ensure, Problem } from '../hub.ts'
import type { Directory } from './directory.ts'
import { target, command, requiresExecution, type Action, type Payload, type Target } from './commands.ts'

export function protectedRequest(req: FastifyRequest) {
  // Only the direct local listener, including an SSH -L forward. The HTTP reverse proxy is catalog-only.
  ensure(
    req.ip === '127.0.0.1' &&
      /^(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(req.headers.host ?? '') &&
      !Object.keys(req.headers).some((k) => k === 'forwarded' || k.startsWith('x-forwarded-')) &&
      (!req.headers.origin || req.headers.origin === 'http://' + req.headers.host),
    '请通过 SSH 本机转发打开中心工作台',
    403,
  )
}
export function egriCall(
  d: Directory,
  t: Target,
  action: Action,
  authorized: () => void,
  receive: (p: Payload) => void,
) {
  const link = d.online.get(t.peer)
  function check() {
    authorized()
    const grant = d.grant(t.peer),
      cache = d.cache.get(t.peer)
    const p = grant?.projects.find((p) => p.id === t.project)
    ensure(
      grant?.revision === t.revision &&
        grant.allowed.includes(t.project) &&
        p?.access &&
        (!requiresExecution(action) || p.access === 'execute'),
      '项目未授权此操作',
      403,
    )
    ensure(
      link &&
        link === d.online.get(t.peer) &&
        link.epoch === t.epoch &&
        link.rpc &&
        link.send &&
        cache?.visible.includes(t.project),
      '设备或授权已变化，请刷新',
      409,
    )
    if (action.session)
      ensure(
        cache?.sessions.some((s) => s.id === action.session && s.project === t.project),
        '会话不在授权项目内',
        403,
      )
    if (action.op === 'send') ensure(grant.agents.includes(action.agent), '设备未安装此 Agent', 409)
  }
  check()
  const active = link!.rpc!,
    send = link!.send!,
    key = randomUUID()
  ensure(active.size < 48, '设备请求繁忙', 429)
  const unsubscribe = () => {
    if (active.delete(key) && action.op === 'watch') send({ type: 'unsubscribe', key })
  }
  active.set(key, (p) => {
    try {
      check()
    } catch {
      p = { kind: 'error', error: '连接或授权已变化，请重新核对任务。' }
    }
    if (action.op !== 'watch' || p.kind === 'error') unsubscribe()
    receive(p)
  })
  try {
    send({ type: 'call', key, project: t.project, revision: t.revision, action })
  } catch (e) {
    unsubscribe()
    throw e
  }
  return { unsubscribe, check }
}

export function deviceRoutes(app: FastifyInstance, d: Directory, owner: (req: FastifyRequest) => void) {
  app.post('/api/devices/action', async (req) => {
    const guard = () => {
      owner(req)
      protectedRequest(req)
    }
    guard()
    const input = z.strictObject({ target, action: command }).parse(req.body)
    ensure(input.action.op !== 'watch', '请通过实时入口查看')
    const response = await new Promise<Payload>((resolve, reject) => {
      const sub = egriCall(d, input.target, input.action, guard, (p) => {
        clearTimeout(timer)
        resolve(p)
      })
      const timer = setTimeout(() => {
        sub.unsubscribe()
        reject(new Problem('未确认执行结果，请查看会话，未自动重试。', 504))
      }, 12000)
    })
    if (response.kind === 'error') throw new Problem(response.error, 409)
    return response
  })
  app.get('/api/devices/stream', async (req, res) => {
    const guard = () => {
      owner(req)
      protectedRequest(req)
    }
    guard()
    const { session, ...t } = target
      .extend({ revision: z.coerce.number().int().positive(), session: z.string() })
      .parse(req.query)
    const action = command.parse({ op: 'watch', session })
    const stream = new PassThrough({ highWaterMark: 2 * 1024 * 1024 })
    const sub = egriCall(d, t, action, guard, (p) => {
      if (!stream.write('data: ' + JSON.stringify(p) + '\n\n')) stream.destroy()
      if (p.kind === 'error') stream.end()
    })
    const timer = setInterval(() => {
      try {
        sub.check()
        if (!stream.write(': ping\n\n')) stream.destroy()
      } catch {
        stream.destroy()
      }
    }, 5000)
    stream.once('close', () => {
      clearInterval(timer)
      sub.unsubscribe()
    })
    res.raw.once('close', () => stream.destroy())
    stream.write(': connected\n\n')
    return res
      .header('Cache-Control', 'private, no-store')
      .header('Content-Type', 'text/event-stream')
      .header('X-Accel-Buffering', 'no')
      .send(stream)
  })
}
