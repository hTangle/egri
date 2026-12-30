import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { ensure } from '../hub.ts'
import type { Payload } from './commands.ts'
import {
  identity,
  deviceName,
  keyId,
  digest,
  type Project,
  type Meta,
  type Summary,
  type Identity,
} from './protocol.ts'

export const change = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('approve'),
    request: z.string().uuid(),
    code: z.string().regex(/^[A-F0-9]{8}$/),
    projects: z.array(keyId).min(1),
  }),
  z.strictObject({ op: z.literal('reject'), request: z.string().uuid() }),
  z.strictObject({ op: z.literal('rename'), id: keyId, revision: z.number(), name: deviceName }),
  z.strictObject({
    op: z.literal('scope'),
    id: keyId,
    revision: z.number(),
    projects: z.array(keyId).max(100),
  }),
  z.strictObject({ op: z.literal('revoke'), id: keyId, revision: z.number() }),
])
type Operation = z.infer<typeof change>
type Grant = Meta & { id: string; allowed: string[]; revision: number; paired: number; lastSeen?: number }
type RecordBook = { key: Identity; grants: Grant[]; events: { at: number; name: string; action: string }[] }
type SessionView = { at: number; visible: string[]; sessions: Summary[] }
export type Pending = {
  id: string
  meta: Meta
  code: string
  expires: number
  peer: string
  finish: (g?: Grant) => void
}
export type Link = {
  close: (removed?: string[]) => void
  at: number
  epoch?: string
  send?: (v: unknown) => void
  rpc?: Map<string, (p: Payload) => void>
}
function selected(ids: string[], offered: Project[]) {
  ensure(
    ids.length <= offered.length &&
      new Set(ids).size === ids.length &&
      ids.every((id) => offered.some((p) => p.id === id)),
    '授权范围已变化',
    409,
  )
  return ids
}
export class Directory {
  private path: string
  private book: RecordBook
  pending = new Map<string, Pending>()
  online = new Map<string, Link>()
  cache = new Map<string, SessionView>()
  constructor(home: string) {
    this.path = join(home, 'devices.json')
    this.book = existsSync(this.path)
      ? JSON.parse(readFileSync(this.path, 'utf8'))
      : { key: identity(), grants: [], events: [] }
    if (!existsSync(this.path)) this.save(this.book)
  }
  get key() {
    return this.book.key
  }
  grant(peer: string) {
    return this.book.grants.find((g) => g.id === peer)
  }
  private save(book: RecordBook) {
    const tmp = this.path + '.' + randomUUID()
    try {
      writeFileSync(tmp, JSON.stringify(book), { mode: 0o600, flag: 'wx', flush: true })
      renameSync(tmp, this.path)
      this.book = book
    } finally {
      if (existsSync(tmp)) rmSync(tmp)
    }
  }
  private commit(grants: Grant[], name: string, action: string) {
    this.save({
      ...this.book,
      grants,
      events: [{ at: Date.now(), name, action }, ...this.book.events].slice(0, 50),
    })
  }
  apply(input: Operation) {
    if (input.op === 'approve' || input.op === 'reject') {
      const req = this.pending.get(input.request)
      ensure(req && req.expires > Date.now() && !this.grant(req.peer), '配对请求已失效', 409)
      if (input.op === 'reject') {
        this.pending.delete(req.id)
        req.finish()
        return
      }
      ensure(input.code === req.code, '请核对 Mac 上的配对码', 403)
      ensure(this.book.grants.length < 32, '设备数量已达上限')
      const g = {
        ...req.meta,
        id: req.peer,
        allowed: selected(input.projects, req.meta.projects),
        revision: 1,
        paired: Date.now(),
      }
      this.commit([...this.book.grants, g], g.name, '已配对')
      this.pending.delete(req.id)
      req.finish(g)
      return
    }
    const g = this.grant(input.id)
    ensure(g && g.revision === input.revision, '设备授权已变化，请刷新', 409)
    const rows = this.book.grants.filter((v) => v !== g)
    if (input.op === 'revoke') this.commit(rows, g.name, '已撤销')
    else {
      const next = { ...g, revision: g.revision + 1 }
      if (input.op === 'rename') next.name = input.name
      else next.allowed = selected(input.projects, g.projects)
      this.commit([...rows, next], next.name, input.op === 'rename' ? '已改名' : '已调整项目权限')
    }
    // Force a fresh challenge on every ACL change. Ignore late packets immediately.
    this.cache.delete(g.id)
    const link = this.online.get(g.id)
    this.online.delete(g.id)
    const allowed = this.grant(g.id)?.allowed ?? []
    const removed = g.allowed.filter(
      (id) => !allowed.includes(id) && g.projects.some((p) => p.id === id && p.access === 'execute'),
    )
    link?.close(removed)
  }
  view() {
    return {
      requests: Array.from(this.pending.values(), ({ id, meta, expires, peer }) => ({
        id,
        ...meta,
        expires,
        fingerprint: peer.slice(0, 16),
      })),
      events: this.book.events,
      devices: this.book.grants.map((g) => {
        const link = this.online.get(g.id),
          cached = this.cache.get(g.id)
        const online = !!link
        return {
          ...g,
          epoch: link?.epoch,
          online,
          lastSeen: link?.at ?? cached?.at ?? g.lastSeen,
          visible: cached?.visible ?? [],
          sessions: cached?.sessions ?? [],
        }
      }),
    }
  }
  connected(peer: string, meta: Meta, link: Link) {
    const g = this.grant(peer)
    ensure(g && g.os === meta.os, '设备未授权', 403)
    const rows = this.book.grants.map((r) =>
      r === g ? { ...g, lastSeen: Date.now(), agents: meta.agents } : r,
    )
    this.save({ ...this.book, grants: rows })
    const old = this.online.get(peer)
    this.cache.delete(peer)
    this.online.set(peer, link)
    old?.close()
  }
  disconnect(peer: string, link: Link) {
    if (this.online.get(peer) !== link) return
    this.online.delete(peer)
    const cache = this.cache.get(peer)
    if (cache) cache.at = link.at
  }
}
export type DeviceView = ReturnType<Directory['view']>
export const fingerprint = (key: string) => digest(key)
