import { z } from 'zod'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Member } from '../shared.ts'
import { ensure } from './hub.ts'
import type { Hub } from './hub.ts'
import { isGroup } from './agent-memory.ts'
import { available } from './work.ts'
import { taskMemoryMode } from './task-memory.ts'
import { key } from './store.ts'

const id = z.string().min(1).max(64)
const task = z.union([
  z.strictObject({ id, task: id, remembered: z.boolean() }),
  z.strictObject({ id, origin: id.optional(), title: z.string().trim().min(1).max(240) }),
  z.strictObject({ id, task: id, done: z.boolean() }),
  z.strictObject({ id, task: id, paused: z.boolean() }),
  z.strictObject({ id, task: id, remove: z.literal(true) }),
])
const skill = z.strictObject({
  id,
  name: z.string().trim().min(1).max(90),
  content: z.string().trim().min(1).max(6000),
})

export function registerBotActions(
  app: FastifyInstance,
  hub: Hub,
  account: (req: FastifyRequest) => Member,
) {
  function session(user: Member, id: string) {
    const s = hub.get(user, id)
    ensure(s.bot && !isGroup(s) && !s.archived, '请选择未归档的个人机器人会话', 403)
    const bot = hub.store.bots.get(s.bot)
    ensure(bot, '机器人不可用', 403)
    return { s, bot }
  }
  app.post('/api/task', async (req) => {
    const a = task.parse(req.body)
    const user = account(req)
    const { s } = session(user, a.id)
    const tasks = (s.tasks ??= [])
    if ('title' in a) {
      ensure(!tasks.some((t) => t.title === a.title && !t.done), '已经在跟踪该任务', 409)
      ensure(tasks.length < 50, '单个会话最多跟踪 50 项任务')
      if (a.origin)
        ensure(
          hub.store.db
            .prepare(
              "SELECT 1 FROM messages WHERE session=? AND json_extract(json,'$.id')=? AND seq NOT IN (SELECT seq FROM team_retired) AND json_extract(json,'$.role')='assistant' AND coalesce(json_extract(json,'$.codeVersion'),'')=?",
            )
            .get(s.id, a.origin, s.codeVersion ?? ''),
          '原答复不可用',
          409,
        )
      tasks.push({ id: key(), title: a.title, done: false, updated: Date.now(), origin: a.origin })
    } else {
      const item = tasks.find((t) => t.id === a.task)
      ensure(item, '找不到任务', 404)
      if ('remove' in a) s.tasks = tasks.filter((t) => t.id !== a.task)
      else if ('remembered' in a) {
        ensure(
          user.id === 'admin' &&
            user.role === 'admin' &&
            s.owner === user.id &&
            (!a.remembered || taskMemoryMode(hub, s, item)),
          '仅本人可记住未关联其他渠道的个人任务，请核对私聊记忆设置和标题',
          403,
        )
        item.remembered = a.remembered ? Date.now() : undefined
      } else if ('paused' in a) {
        if (item.paused && !a.paused) item.resumedAt = Date.now()
        item.paused = a.paused
      } else {
        if (a.done)
          ensure(
            !hub.store.work
              .all()
              .some(
                (w) =>
                  w.source === s.id &&
                  w.task === a.task &&
                  !w.closed &&
                  w.state !== 'removed' &&
                  available(hub.store, w),
              ),
            '请在任务中心核对开发结果后完成',
            409,
          )
        item.done = a.done
      }
      item.updated = Date.now()
    }
    s.updated = Date.now()
    hub.store.sessions.put(s)
    hub.changed()
    return { ok: true }
  })
  // A generated answer is only a suggestion. Only an explicit administrator
  // edit can publish it to the selected bot. No executable is installed.
  app.post('/api/skill', async (req) => {
    const a = skill.parse(req.body)
    const user = account(req)
    const { bot } = session(user, a.id)
    ensure(
      user.id === 'admin' && user.role === 'admin' && bot.backend === 'personal',
      '团队技能请先提交审核',
      403,
    )
    ensure(bot.skills.length < 16, '每个机器人最多配置 16 项技能')
    ensure(!bot.skills.some((s) => s.name === a.name), '技能名称已存在', 409)
    return hub.saveBot(user, { ...bot, skills: [...bot.skills, { name: a.name, content: a.content }] })
  })
}
