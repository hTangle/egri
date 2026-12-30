import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { memoryKinds, memoryPageSize, type Member, type MemoryKind } from '../shared.ts'
import { allowed, ensure, type Hub } from './hub.ts'
import { safeFact, validRelation } from './memory-records.ts'
import { nativeOwner } from './runtime/http.ts'

const bot = z.string().min(1).max(64)
const item = { bot, id: z.string().uuid(), updated: z.int().nonnegative() }
const fields = {
  kind: z.enum(Object.keys(memoryKinds) as MemoryKind[]),
  text: z.string().trim().min(1).max(360),
}
const edit = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('access'), ...item, localOnly: z.boolean() }),
  z.strictObject({
    action: z.literal('skill'),
    ...item,
    skill: z
      .strictObject({
        name: z.string().trim().min(2).max(48),
        content: z.string().trim().min(1).max(360),
      })
      .nullable(),
  }),
  z.strictObject({ action: z.literal('add'), bot, ...fields, localOnly: z.boolean().optional() }),
  z.strictObject({ action: z.literal('edit'), ...item, ...fields }),
  z.strictObject({ action: z.literal('delete'), ...item }),
  z.strictObject({ action: z.literal('undo'), bot, version: z.int().positive() }),
  z.strictObject({ action: z.literal('review'), bot, review: z.string().uuid(), accept: z.boolean() }),
])
const line = z.string().trim().min(1).max(150)
const groupEdit = z.strictObject({
  bot,
  id: z.string().length(64),
  updated: z.int().nonnegative(),
  summary: z.string().trim().min(1).max(400),
  decisions: z.array(line).max(5),
  tasks: z.array(line).max(5),
})

export function registerAgentMemory(
  app: FastifyInstance,
  hub: Hub,
  account: (req: FastifyRequest) => Member,
) {
  // Never accept the identity of a memory owner from the client, including administrators.
  function scope(req: FastifyRequest, id: string) {
    const user = account(req)
    const current = hub.store.bots.get(id)
    ensure(current && current.backend !== 'faq' && allowed(user, current), '无权访问该智能体的记忆', 403)
    return user.id
  }
  app.get('/api/private-memories', async (req) => {
    const { bot: id } = z.strictObject({ bot }).parse(req.query)
    return hub.store.memory.page(id, scope(req, id))
  })
  // Keep search terms and private record identifiers out of URLs.
  app.post('/api/private-memories', async (req) => {
    const input = z
      .union([
        z.strictObject({
          bot,
          query: z.string().trim().max(400),
          page: z
            .int()
            .min(0)
            .max(Math.floor(Number.MAX_SAFE_INTEGER / memoryPageSize)),
        }),
        z.strictObject({ bot, ids: z.array(z.string().uuid()).max(7) }),
      ])
      .parse(req.body)
    const owner = scope(req, input.bot)
    if ('ids' in input) {
      const items = hub.store.memory.byIds(input.bot, owner, input.ids).filter((item) => !item.localOnly)
      return { items, total: items.length }
    }
    return hub.store.memory.page(input.bot, owner, input.query, input.page)
  })
  app.post('/api/private-memory', async (req) => {
    const a = edit.parse(req.body)
    const owner = scope(req, a.bot)
    const memory = hub.store.memory
    if (a.action === 'undo') {
      ensure(
        hub.store.transaction(() => memory.undo(a.bot, owner, a.version)),
        '整理记录已失效，请刷新',
        409,
      )
      hub.changed()
      return { ok: true }
    }
    if (a.action === 'review') {
      ensure(
        !a.accept || hub.store.bots.get(a.bot)?.privateMemory !== 'off',
        '记忆已暂停，请恢复后再采纳',
        409,
      )
      ensure(
        hub.store.transaction(() => memory.resolveReview(a.bot, owner, a.review, a.accept)),
        '更正建议已失效或与已有记忆重复，请刷新',
        409,
      )
      hub.changed()
      return { ok: true }
    }
    if (a.action === 'access' || a.action === 'skill') {
      if (a.action === 'skill' && a.skill) {
        ensure(hub.store.bots.get(a.bot)?.privateMemory !== 'off', '请先恢复私聊记忆', 409)
        ensure(
          safeFact(a.skill.name) && safeFact(a.skill.content.replace(/\r?\n/g, ' ')),
          '请移除凭据、敏感信息或控制指令',
        )
      }
      ensure(
        hub.store.transaction(() => memory.configure(a.bot, owner, a.id, a.updated, a)),
        '记忆已变化、名称重复或不允许此操作，请刷新后核对',
        409,
      )
      hub.changed()
      return { ok: true }
    }
    if (a.action !== 'delete') {
      ensure(safeFact(a.text), '请填写单行事实，不要包含凭据、敏感信息或控制指令')
      if (a.kind === 'relation') ensure(validRelation(a.text), '请填写主体、关系和对象')
    }
    if (a.action === 'add') {
      const id = hub.store.transaction(() => {
        const id = memory.add(a.bot, owner, a.kind, a.text, 'manual', a.localOnly ?? a.kind === 'relation')
        ensure(id, '内容重复或无效，请核对已有记忆', 409)
        return id
      })
      hub.changed()
      return { id }
    }
    ensure(
      hub.store.transaction(() =>
        memory.change(a.bot, owner, a.id, a.updated, a.action === 'delete' ? undefined : a),
      ),
      '记录已变化或内容重复，请刷新',
      409,
    )
    hub.changed()
    return { ok: true }
  })
  app.post('/api/group-memory-edit', async (req) => {
    ensure(hub.native && nativeOwner(account(req)), '仅工作台所有者可编辑群记忆', 403)
    const { bot, id, updated, ...changes } = groupEdit.parse(req.body)
    ensure(hub.platformBots.feishu === bot, '飞书接入已变化', 409)
    const chat = hub.store.notebook.edit(bot, id, updated, changes)
    ensure(chat, '摘要已变化或含敏感信息，请核对后重试', 409)
    hub.groups.cancel(bot, (c) => c === chat)
    hub.changed()
    return { ok: true }
  })
}
