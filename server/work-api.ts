import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Member } from '../shared.ts'
import { hideLocalPaths } from './assistant-paths.ts'
import { nativeOwner } from './runtime/http.ts'
import { ensure, type Hub } from './hub.ts'
import { key } from './store.ts'
import { addWork, available, routeKey, workStatus, workAnswer } from './work.ts'
import type { Runtime } from './runtime/manager.ts'
import { shareableText, credential } from './runtime/steps.ts'
import { chatCompletion } from './chat-completion.ts'
import { registerTaskNotices } from './task-notices.ts'
import { listTasks } from './task-center.ts'
import { workProgress } from './work-progress.ts'
import { z } from 'zod'

const id = z.string().min(1).max(64)
const input = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('watch'), id, revision: id, paused: z.boolean() }),
  z.strictObject({
    op: z.literal('next'),
    id,
    revision: id,
    stage: z.enum(['develop', 'verify']),
    text: z.string().trim().min(1).max(32000),
  }),
  z.strictObject({
    op: z.literal('verdict'),
    id,
    revision: id,
    passed: z.boolean(),
    note: z.string().trim().min(1).max(3000),
    reply: z.string().trim().max(6000),
  }),
  z.strictObject({
    op: z.literal('draft'),
    source: id,
    question: id.optional(),
    task: id.optional(),
    answer: id.optional(),
    target: z.string().uuid(),
    text: z.string().trim().min(1).max(32000),
    revision: id.optional(),
    access: z.string().max(80),
    epoch: z.string().max(64),
  }),
  z.strictObject({
    op: z.literal('save'),
    id,
    revision: id,
    note: z.string().trim().max(3000),
    reply: z.string().trim().max(6000),
    close: z.boolean(),
  }),
])
export function registerWorkApi(
  app: FastifyInstance,
  hub: Hub,
  runtime: Runtime,
  account: (req: FastifyRequest) => Member,
) {
  const { store } = hub
  function owner(req: FastifyRequest) {
    const user = account(req)
    ensure(nativeOwner(user), '仅限本机所有者', 403)
    return user
  }
  registerTaskNotices(app, hub, runtime, owner)
  app.get('/api/tasks', async (req, reply) => {
    const user = owner(req)
    reply.header('Cache-Control', 'private, no-store')
    return { items: listTasks(hub, runtime, user) }
  })
  app.get('/api/private-results', async (req, reply) => {
    const user = owner(req)
    const { source, task } = z
      .strictObject({ source: id, task: id.optional(), revision: z.string().max(128).optional() })
      .parse(req.query)
    const s = hub.get(user, source)
    ensure(
      s.owner === user.id && s.inbox === 'feishu' && !s.groupRoom && !s.groupOrigin && !s.archived,
      '仅限本人飞书咨询',
      403,
    )
    const targets = new Set(runtime.index().sessions.map((t) => t.id))
    reply.header('Cache-Control', 'private, no-store')
    return {
      items: hub.native?.dispatches.history(s.id, task, targets).filter((t) => targets.has(t.target)) ?? [],
    }
  })
  app.post('/api/private-results', async (req) => {
    const user = owner(req)
    const { source, task, target, action } = z
      .strictObject({ source: id, task: id, target: id, action: z.enum(['retry', 'stop']) })
      .parse(req.body)
    const s = hub.get(user, source)
    ensure(
      hub.native &&
        s.owner === user.id &&
        s.inbox === 'feishu' &&
        !s.groupRoom &&
        !s.groupOrigin &&
        !s.archived,
      '仅限本人私聊',
      403,
    )
    hub.native.dispatches.analysis.control(
      source,
      task,
      target,
      action,
      new Set(runtime.index().sessions.map((t) => t.id)),
    )
    return { ok: true }
  })
  app.get('/api/work', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store')
    const user = owner(req)
    const { id: detail, source } = z.object({ id: id.optional(), source: id.optional() }).parse(req.query)
    const targets = new Map(runtime.index().sessions.map((s) => [s.id, s]))
    const rows = detail ? [store.work.get(detail)] : store.work.all().reverse()
    return {
      items: rows.flatMap((w) => {
        if (!w || !available(store, w) || !targets.has(w.target) || (source && source !== w.source))
          return []
        const s = w.source ? store.sessions.get(w.source) : undefined
        if (s && !hub.canRead(user, s)) return []
        const bot = store.bots.get(w.bot)!
        const progress = workProgress(store, w)
        const writer =
          bot.backend === 'personal' && hub.personal
            ? bot.model || 'Claude Code 默认模型'
            : bot.backend === 'model' && hub.model
              ? bot.model || hub.model.name
              : undefined
        return [
          {
            writer,
            backend: bot.backend,
            id: w.id,
            revision: w.revision,
            source: w.source,
            task: w.task,
            answer: w.answer,
            group: w.group,
            created: w.created,
            turn: w.turn,
            title: s?.tasks?.find((t) => t.id === w.task)?.title ?? (w.group ? '群写入申请' : '智能体答复'),
            origin: s?.inbox ? '飞书私聊' : w.group ? '飞书群' : '个人工作台',
            target: w.target,
            targetTitle: targets.get(w.target)!.title,
            ...workStatus(store, w),
            phase: progress.phase,
            paused: progress.paused,
            ...(detail
              ? {
                  ...progress,
                  stage: w.stage ?? 'develop',
                  verification: w.verification,
                  previous: w.previous?.map((r) => ({
                    ...r,
                    result: workAnswer(store, { ...w, turn: r.turn }),
                  })),
                }
              : {}),
            closed: w.closed,
            ...(detail ? { result: workAnswer(store, w), note: w.note, reply: w.reply } : {}),
          },
        ]
      }),
    }
  })
  // Only the owner-approved note is sent. No source chat, tool log or memory is available to the writer.
  const writing = new Map<string, { ctrl: AbortController; finished: Promise<void> }>()
  app.addHook('onClose', async () => {
    for (const request of writing.values()) request.ctrl.abort()
    await Promise.allSettled([...writing.values()].map((request) => request.finished))
  })
  app.post('/api/work-reply', async (req) => {
    const user = owner(req)
    const a = z
      .strictObject({
        id,
        revision: id,
        note: z.string().trim().min(1).max(3000),
        writer: z.string(),
        backend: z.string(),
      })
      .parse(req.body)
    const w = store.work.get(a.id)
    ensure(w && w.revision === a.revision && available(store, w), '交接已变化', 409)
    if (w.source) hub.get(user, w.source)
    runtime.detail(w.target)
    const bot = store.bots.get(w.bot)!
    ensure(
      bot.backend === a.backend &&
        (bot.backend === 'personal'
          ? !!hub.personal && a.writer === (bot.model || 'Claude Code 默认模型')
          : bot.backend === 'model' && !!hub.model && a.writer === (bot.model || hub.model.name)),
      '模型已变化，请刷新',
      409,
    )
    ensure(!credential.test(a.note), '核对结果可能含有凭据，请移除')
    ensure(!writing.has(w.id), '正在起草，请稍候', 409)
    const job = key(),
      ctrl = new AbortController()
    let settle!: () => void
    const finished = new Promise<void>((resolve) => {
      settle = resolve
    })
    writing.set(w.id, { ctrl, finished })
    hub.controllers.set(job, ctrl)
    const system =
      '只根据用户核实过的事实，写一段给同事的简短中文回复。保留不确定性，不添加事实或执行指令。仅输出正文。'
    const note = hideLocalPaths(a.note, hub.personalRoots)
    const signal = ctrl.signal
    try {
      const result = await store.ledger.track(
        {
          scope: bot.id,
          job,
          session: w.source ?? '',
          source: '回复起草',
          origin: w.id,
          agent: bot.backend,
          model: bot.model ?? (bot.backend === 'model' ? hub.model?.name : undefined),
        },
        signal,
        () =>
          bot.backend === 'personal'
            ? hub.personal!(
                {
                  id: job,
                  session: job,
                  agent: 'claude',
                  botModel: bot.model,
                  system,
                  prompt: note,
                  timeouts: store.timeouts,
                },
                signal,
              )
            : chatCompletion(
                hub.model!,
                bot.model,
                system,
                [{ role: 'user', content: note }],
                signal,
                undefined,
                undefined,
                false,
                store.timeouts,
              ),
      )
      owner(req)
      ensure(
        !signal.aborted &&
          available(store, w) &&
          store.work.get(w.id)?.revision === a.revision &&
          JSON.stringify(bot) === JSON.stringify(store.bots.get(w.bot)),
        '交接或配置已变化，未采用草稿',
        409,
      )
      ensure(
        result.answer && !result.error && !credential.test(result.answer),
        '未生成可用草稿，请检查模型或手动编辑',
      )
      return { response: hideLocalPaths(result.answer, hub.personalRoots).slice(0, 6000) }
    } finally {
      writing.delete(w.id)
      hub.controllers.delete(job)
      settle()
    }
  })
  app.post('/api/work', async (req) => {
    const user = owner(req)
    const a = input.parse(req.body)
    return store.transaction(() => {
      if (a.op === 'draft') {
        const s = hub.get(user, a.source)
        ensure(
          s.bot &&
            !s.groupRoom &&
            !s.groupOrigin &&
            !s.archived &&
            !s.links.some((l) => l.group) &&
            [a.task, a.question, a.answer].filter(Boolean).length === 1,
          '仅支持本人咨询或待办',
          403,
        )
        ensure((s.codeVersion ?? '') === a.epoch, '项目授权已变化', 409)
        const task = s.tasks?.find((t) => t.id === a.task && !t.done)
        if (a.task) {
          ensure(task, '原任务已变化', 409)
          ensure(
            !store.work
              .all()
              .some(
                (w) =>
                  w.source === s.id &&
                  w.task === a.task &&
                  !w.closed &&
                  w.state !== 'removed' &&
                  available(store, w),
              ),
            '该待办已在跟踪开发进度，请在任务中心继续',
            409,
          )
        }
        const answer = a.question ?? a.answer ?? task?.origin
        if (a.question) {
          ensure(
            s.inbox === 'feishu' &&
              s.owner === user.id &&
              !s.codeVersion &&
              shareableText('草稿', a.text) &&
              store.db
                .prepare(
                  "SELECT 1 FROM messages WHERE session=? AND json_extract(json,'$.id')=? AND json_extract(json,'$.role')='user' AND json_extract(json,'$.source')='feishu' AND json_extract(json,'$.draftReason') IS NOT NULL",
                )
                .get(s.id, a.question),
            '仅可转交本人可见的安全文字，请核对消息与敏感内容',
            403,
          )
        } else if (answer)
          ensure(
            store.db
              .prepare(
                `SELECT 1 FROM messages WHERE session=? AND seq NOT IN (SELECT seq FROM team_retired) AND json_extract(json,'$.id')=? AND json_extract(json,'$.role')='assistant' AND coalesce(json_extract(json,'$.codeVersion'),'')=?`,
              )
              .get(s.id, answer, a.epoch),
            '答复不可用',
            409,
          )
        const target = runtime.detail(a.target).session
        ensure(!target.plugin, '插件会话暂不接收工作交接', 403)
        ensure(target.active && !target.archived && !target.local, '目标开发会话不可用', 409)
        ensure(
          (target.feishuAccess?.revision ?? '') === a.access &&
            (!target.links.length || (!!a.access && !s.codeVersion && !a.question)),
          '请重新核对接收方或选择未关联平台的会话',
          409,
        )
        const prior = store.reviewDrafts.get(a.target)
        ensure(
          prior?.revision === a.revision && (!prior || prior.work?.length),
          '草稿已改变或有群写入草稿',
          409,
        )
        const refs = prior?.work ?? []
        ensure(refs.length < 20, '请先处理已有交接')
        for (const ref of refs) {
          const w = store.work.get(ref)
          ensure(
            w &&
              available(store, w) &&
              w.route === routeKey(target) &&
              !(w.source === a.source && (a.task ? w.task === a.task : w.answer === answer)),
            '已转交或授权已变化',
            409,
          )
        }
        const text = [prior?.text, a.text].filter(Boolean).join('\n\n')
        ensure(text.length <= 32000, '合并后草稿过长')
        const work = addWork(store, {
          source: s.id,
          bot: s.bot,
          task: a.task,
          answer,
          target: a.target,
          route: routeKey(target),
          epoch: s.codeVersion,
        })
        store.reviewDrafts.put({
          id: a.target,
          text,
          revision: key(),
          work: [...refs, work],
          personal: true,
        })
        runtime.refresh(a.target)
        return { ok: true, id: work }
      }
      const w = store.work.get(a.id)
      ensure(w && w.revision === a.revision && available(store, w), '交接已更新或不可用', 409)
      const s = w.source ? hub.get(user, w.source) : undefined
      const target = runtime.detail(w.target).session
      const task = s?.tasks?.find((t) => t.id === w.task)
      if (a.op !== 'save') ensure(!w.closed && !task?.done, '原任务已结束', 409)
      if (a.op === 'watch') {
        if (task && s) {
          if (task.paused && !a.paused) task.resumedAt = Date.now()
          task.paused = a.paused
          task.updated = Date.now()
          store.sessions.put(s)
        }
        store.work.put({
          ...w,
          resumedAt: w.paused && !a.paused ? Date.now() : w.resumedAt,
          paused: a.paused,
          revision: key(),
        })
        hub.changed()
        return { ok: true }
      }
      if (a.op === 'next') {
        const state = workProgress(store, w).state
        ensure(
          !target.thinking && !target.pending && !target.queuedCount,
          '目标会话仍有其他任务，请结束后再继续',
          409,
        )
        ensure(
          !['running', 'draft', 'queued'].includes(state) &&
            (a.stage === 'develop' || (state === 'done' && w.verification !== 'failed')),
          '请先核对当前轮次，确认可以继续',
          409,
        )
        ensure(
          target.active &&
            !target.local &&
            !target.archived &&
            !target.plugin &&
            !target.links.length &&
            w.route === routeKey(target),
          '接收方或授权已变化，请检查开发会话',
          409,
        )
        ensure(!store.reviewDrafts.get(target.id), '请先处理已有交接草稿', 409)
        const previous = [...(w.previous ?? [])]
        if (w.turn)
          previous.push({
            turn: w.turn,
            stage: w.stage ?? 'develop',
            note: w.note,
            reply: w.reply,
            verification: w.verification,
          })
        store.work.put({
          ...w,
          previous,
          state: 'draft',
          stage: a.stage,
          turn: undefined,
          item: undefined,
          verification: undefined,
          note: undefined,
          reply: undefined,
          revision: key(),
        })
        store.reviewDrafts.put({
          id: target.id,
          revision: key(),
          text: a.text,
          work: [w.id],
          personal: true,
        })
        runtime.refresh(target.id)
        hub.changed()
        return { ok: true }
      }
      if (a.op === 'verdict') {
        ensure(
          w.stage === 'verify' && workStatus(store, w).state === 'done',
          '请等验证轮次结束后再核对',
          409,
        )
        store.work.put({
          ...w,
          changedAt: Date.now(),
          verification: a.passed ? 'passed' : 'failed',
          note: a.note,
          reply: a.reply,
          revision: key(),
        })
        hub.changed()
        return { ok: true }
      }
      if (a.close) {
        ensure(
          (w.stage !== 'verify' && !w.previous?.some((r) => r.stage === 'verify')) ||
            w.verification === 'passed',
          '请先核对验证结果',
          409,
        )
        ensure(workStatus(store, w).state === 'done' && a.note, '请在执行成功后核对并填写结果', 409)
        if (s && w.task) {
          const task = s.tasks?.find((t) => t.id === w.task)
          ensure(task, '原任务已移除', 409)
          task.done = true
          task.updated = Date.now()
          s.updated = Date.now()
          store.sessions.put(s)
        }
      }
      store.work.put({
        ...w,
        changedAt: a.close && !w.closed ? Date.now() : w.changedAt,
        revision: key(),
        note: a.note,
        reply: a.reply,
        closed: a.close || w.closed,
      })
      hub.changed()
      return { ok: true }
    })
  })
}
