import { Readable } from 'node:stream'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { ensure } from './hub.ts'
import type { Hub } from './hub.ts'
import { visible } from './bridge-messages.ts'

const updates = new Set([
  'message-received',
  'messages-invalidated',
  'messages-consumed',
  'scheduled-matured',
  'session-updated',
  'session-ended',
  'session-removed',
])
const refresh = 'data: refresh\n\n'

const row = z.object({
  id: z.string().min(1),
  seq: z.int(),
  createdAt: z.number(),
  invokedAt: z.number().nullish(),
  localId: z
    .string()
    .nullish()
    .transform((value) => value ?? undefined),
  content: z.object({ role: z.enum(['agent', 'assistant']), content: z.unknown() }),
})
// Project only visible assistant text and tool names. User messages, errors,
// permissions and other state changes use the authenticated snapshot.
function frame(event: { type: string; message?: unknown }) {
  if (event.type === 'messages-invalidated' || event.type === 'session-removed') return 'data: reset\n\n'
  if (event.type !== 'message-received') return refresh
  const parsed = row.safeParse(event.message)
  if (!parsed.success) return refresh
  const message = visible(parsed.data, true)
  if (!message || message.role === 'error') return refresh
  return 'data: ' + JSON.stringify({ message }) + '\n\n'
}
export async function* notifications(
  body: ReadableStream<Uint8Array>,
  id: string,
  authorized: () => boolean,
) {
  let pending = ''
  yield ': connected\n\n'
  const decoder = new TextDecoder()
  for await (const chunk of body) {
    const lines = (pending + decoder.decode(chunk, { stream: true })).split('\n')
    pending = lines.pop()!
    if (pending.length > 4 * 1024 * 1024) return
    for (const line of lines) {
      if (!line.startsWith('data:')) continue
      let event
      try {
        event = JSON.parse(line.slice(5))
      } catch {
        continue
      }
      if (event?.type === 'heartbeat') {
        if (!authorized()) return
        yield ': heartbeat\n\n'
      } else if (event?.sessionId === id && updates.has(event.type)) {
        if (!authorized()) return
        yield frame(event)
      }
    }
  }
}

export function registerEvents(app: FastifyInstance, hub: Hub) {
  app.get('/api/bridge/events', async (req, res) => {
    const { id } = z.object({ id: z.string().min(1).max(256) }).parse(req.query)
    const lookup = () => {
      const user = hub.store.user(req.cookies.egri ?? '')
      return user && hub.remote(user)
    }
    const remote = lookup()
    ensure(remote, '无权订阅此会话', 403)
    ensure(remote.api.events, '当前连接未提供会话事件', 404)
    const ctrl = new AbortController()
    res.raw.once('close', () => ctrl.abort())
    const body = await remote.api.events(id, ctrl.signal)
    if (ctrl.signal.aborted) return
    const stream = Readable.from(notifications(body, id, () => lookup() === remote))
    stream.once('close', () => ctrl.abort())
    return res.header('Content-Type', 'text/event-stream').header('X-Accel-Buffering', 'no').send(stream)
  })
}
