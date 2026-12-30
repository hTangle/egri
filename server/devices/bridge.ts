import { randomUUID } from 'node:crypto'
import { createServer, type Socket } from 'node:net'
import { once } from 'node:events'
import { Directory, fingerprint, type Link } from './directory.ts'
import { reply } from './commands.ts'
import {
  frames,
  heartbeat,
  codeFor,
  hello,
  ping,
  proof,
  safeTitle,
  token,
  update,
  verified,
  version,
} from './protocol.ts'

function attach(directory: Directory, socket: Socket) {
  const nonce = token()
  let peer = '',
    request = '',
    revision = 0
  const send = (value: unknown) => {
    if (socket.destroyed || socket.writableEnded) return
    if (socket.writableLength > 4000000) {
      socket.destroy()
      return
    }
    socket.write(JSON.stringify(value) + '\n')
  }
  const close = () => socket.destroy()
  const link: Link = {
    at: Date.now(),
    epoch: randomUUID(),
    send,
    rpc: new Map(),
    close(removed) {
      if (removed?.length && !socket.destroyed) {
        socket.end(JSON.stringify({ type: 'revoke', removed }) + '\n')
        socket.destroySoon()
      } else close()
    },
  }
  const reject = () => {
    if (!socket.destroyed) socket.end('{"type":"denied"}\n')
    socket.destroySoon()
  }
  let deadline = setTimeout(close, 10000)
  const reset = (ms: number) => {
    clearTimeout(deadline)
    deadline = setTimeout(close, ms)
  }
  socket.on('error', close)
  socket.once('close', () => {
    clearTimeout(deadline)
    directory.pending.delete(request)
    directory.disconnect(peer, link)
    for (const pending of [...link.rpc!.values()])
      pending({ kind: 'error', error: '设备离线，未自动重发。' })
    link.rpc!.clear()
  })
  send({ v: version, key: directory.key.public, nonce })
  frames(
    socket,
    (raw) => {
      if (socket.destroyed || socket.writableEnded) return
      if (!peer) {
        const { signature, ...auth } = hello.parse(raw)
        if (!verified(auth.key, [nonce, auth], signature)) return reject()
        peer = fingerprint(auth.key)
        const projects = auth.meta.projects
        if (auth.pair && !projects.length) return reject()
        if (new Set(projects.map((p) => p.id)).size !== projects.length) return reject()
        const authorize = () => {
          const g = directory.grant(peer)
          if (!g || socket.destroyed) return reject()
          link.at = Date.now()
          directory.connected(peer, auth.meta, link)
          revision = g.revision
          const result = { type: 'grant', ids: g.allowed, revision }
          send({ ...result, signature: proof(directory.key, [auth.challenge, nonce, peer, result]) })
          reset(heartbeat * 3)
        }
        if (!auth.pair) {
          if (!directory.grant(peer)) return reject()
          return authorize()
        }
        if (
          directory.grant(peer) ||
          directory.pending.size >= 8 ||
          [...directory.pending.values()].some((p) => p.peer === peer)
        )
          return reject()
        request = randomUUID()
        const lifetime = 180000
        directory.pending.set(request, {
          id: request,
          expires: Date.now() + lifetime,
          peer,
          meta: auth.meta,
          code: codeFor(nonce, auth.key),
          finish: (g) => (g ? authorize() : reject()),
        })
        reset(lifetime)
        return
      }
      const grant = directory.grant(peer)
      if (!grant || revision !== grant.revision || directory.online.get(peer) !== link) return reject()
      if ((raw as { type?: string })?.type === 'reply') {
        const r = reply.parse(raw)
        link.rpc?.get(r.key)?.(r.payload)
        return
      }
      const beat = ping.safeParse(raw)
      if (beat.success) {
        if (beat.data.revision !== revision) return reject()
      } else {
        const report = update.parse(raw)
        const ids = new Set(report.visible)
        if (
          report.revision !== revision ||
          ids.size !== report.visible.length ||
          report.visible.some((id) => !grant.allowed.includes(id)) ||
          report.sessions.some((s) => !ids.has(s.project)) ||
          new Set(report.sessions.map((s) => s.id)).size !== report.sessions.length
        )
          return reject()
        directory.cache.set(peer, {
          at: Date.now(),
          visible: report.visible,
          sessions: report.sessions.map((s) => ({ ...s, title: safeTitle(s.title) })),
        })
      }
      link.at = Date.now()
      reset(heartbeat * 3)
      send({ type: 'ack' })
    },
    reject,
  )
}

export async function listenDevices(directory: Directory, port: number) {
  const clients = new Set<Socket>()
  const server = createServer((socket) => {
    clients.add(socket)
    socket.once('close', () => clients.delete(socket))
    attach(directory, socket)
  })
  server.maxConnections = 48
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('设备入口不可用')
  return {
    port: address.port,
    close: async () => {
      const closed = once(server, 'close')
      server.close()
      for (const socket of clients) socket.destroy()
      await closed
    },
  }
}
