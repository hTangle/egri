import { decisionPrompt, parseDecision } from './cross-review.ts'
import type { NativeAgent } from './protocol.ts'
import type { ReviewBundle } from './review.ts'
import { remoteAgents } from '../../shared.ts'
import { statSync } from 'node:fs'
import { ensure, type Hub } from '../hub.ts'
import { hash, type Records } from '../store.ts'
import type { Runtime } from './manager.ts'
import { checkEvidence } from './analysis-evidence.ts'
import type { Task } from './private-dispatch.ts'

export function identify(directory: string) {
  const stat = statSync(directory, { bigint: true })
  return stat.dev + ':' + stat.ino
}

export class AnalysisControl {
  private hub: Hub
  private runtime: Runtime
  private rows: Records<Task>
  private running: Map<string, Task>
  private valid: (task: Task) => boolean
  private answer: (task: Task) => string | undefined
  constructor(
    hub: Hub,
    runtime: Runtime,
    rows: Records<Task>,
    running: Map<string, Task>,
    valid: (task: Task) => boolean,
    answer: (task: Task) => string | undefined,
  ) {
    this.hub = hub
    this.runtime = runtime
    this.rows = rows
    this.running = running
    this.valid = valid
    this.answer = answer
  }

  hooks(id: string, peers: NativeAgent[] = []) {
    const decision = decisionPrompt(peers)
    const current = () => {
      const r = this.rows.get(id)
      const row = r?.session && this.running.get(r.session)
      ensure(row && row.batch && this.valid(row), '分工已失效', 409)
      return row
    }
    return {
      decisionInstruction: decision?.instruction,
      snapshot: (revision: string) => {
        const row = current()
        const batch = row.batch!
        ensure(
          revision && (!batch.revision || batch.revision === revision),
          '源码快照已变化，请重新发起分析。',
          409,
        )
        batch.revision = revision
        this.rows.put(row)
      },
      inspect: async (root: string) => {
        const row = current()
        const last = this.hub.store.db
          .prepare('SELECT json FROM runtime_messages WHERE session=? ORDER BY seq DESC LIMIT 1')
          .get(row.session!)
        const message = last && JSON.parse(String(last.json))
        if (message?.role !== 'agent' || !message.text?.trim()) return
        const choice = decision && parseDecision(message.text, decision)
        const proof = await checkEvidence(root, choice?.body ?? message.text)
        if (current() === row) {
          row.batch!.proof = proof
          row.batch!.decision = choice?.decision
        }
      },
    }
  }

  private scopeGuard(row: Task, scope: NonNullable<Task['scope']>, directory: string, text: string) {
    return () => {
      const routes = this.runtime.privateTargets()
      const model =
        row.agent === 'claude'
          ? this.hub.store.bots.get(this.hub.platformBots.feishu!)?.model
          : routes.gatewayModel
      ensure(
        this.valid(row) &&
          hash(text) === scope.textHash &&
          routes.agents.includes(row.agent) &&
          scope.route === model &&
          (scope.pins
            ? hash(JSON.stringify(scope.pins)) === scope.identity
            : identify(directory) === scope.identity),
        '项目、模型或权限已改变，请重新发起分析',
        403,
      )
    }
  }

  // Only the settled original cohort can request another review. Group requests
  // for the same reviewer in one fresh read-only session, without a judge call.
  followup(ids: string[], text: string, directory: string, bundle: ReviewBundle) {
    const originals = ids.map((id) => this.rows.get(id))
    if (
      !originals.every(
        (r): r is Task =>
          !!r?.batch &&
          !!r.scope?.pins &&
          this.valid(r) &&
          r.batch.ids.length === ids.length &&
          ids.every((id, i) => r.batch!.ids[i] === id) &&
          !r.batch.attempts &&
          !!r.result &&
          r.result !== 'revoked',
      )
    )
      return []
    const sessions: string[] = []
    const siblings = new Set<string>()
    for (const reviewer of originals) {
      const sources = originals.filter(
        (r) => r !== reviewer && r.result === 'done' && r.batch?.decision?.reviewer === reviewer.agent,
      )
      if (!sources.length) continue
      const scope = reviewer.scope!
      const guard = this.scopeGuard(reviewer, scope, directory, text)
      const id = hash(ids[0] + ':review:' + reviewer.agent)
      const after = sources.map((r) => r.agent)
      const focus =
        '独立核实 ' +
        after.map((a) => remoteAgents[a]).join('、') +
        ' 的疑点，说明原结论成立、不成立或仍缺证据，并给出代码依据'
      try {
        guard()
        const revision = sources[0].batch!.revision
        ensure(
          revision &&
            !this.rows.get(id) &&
            reviewer.result === 'done' &&
            reviewer.batch?.revision === revision,
          '复核任务不可用',
          409,
        )
        const evidence = sources.map((r) => {
          const answer = this.answer(r)
          ensure(
            answer &&
              r.batch?.revision === revision &&
              r.batch.proof?.digest === hash(answer) &&
              r.scope?.identity === scope.identity &&
              r.inbox === reviewer.inbox &&
              r.binding === reviewer.binding,
            '初审结论已变化',
            409,
          )
          return { agent: r.agent, question: r.batch.decision!.question, result: answer.slice(0, 2400) }
        })
        const status = this.runtime.startPrivateTask(
          {
            review: true,
            text,
            directory,
            agent: reviewer.agent,
            model: scope.route,
            reviewMrs: scope.pins,
            claudeEffort: scope.effort,
            hooks: () => this.hooks(id),
          },
          guard,
          (session) => {
            const group = [...this.rows.get(ids[0])!.batch!.ids, id]
            for (const key of group.slice(0, -1)) {
              const member = this.rows.get(key)!
              member.batch!.ids = group
              this.rows.put(member)
              const active = member.session && this.running.get(member.session)
              if (active && active.batch) active.batch.ids = group
            }
            const task: Task = {
              id,
              session,
              agent: reviewer.agent,
              recommended: reviewer.agent,
              created: Date.now(),
              inbox: reviewer.inbox,
              binding: reviewer.binding,
              task: 'review',
              approvedAt: reviewer.approvedAt,
              approvalCard: reviewer.approvalCard,
              request: reviewer.request,
              digest: reviewer.digest,
              scope,
              batch: { ids: group, index: group.length - 1, focus, after, revision, followup: true },
            }
            this.rows.put(task)
            this.running.set(session, task)
            siblings.add(session)
            sessions.push(session)
            this.hub.changed()
          },
          { siblings, bundle, focus, dependencies: async () => JSON.stringify(evidence) },
        )
        ensure(status !== 'busy', '项目正忙', 409)
      } catch {
        const first = this.rows.get(ids[0])!
        first.batch!.skippedReview = true
        this.rows.put(first)
      }
    }
    return sessions
  }

  dependency(id: string) {
    const row = this.rows.get(id)
    if (!row || !this.valid(row)) return
    const answer = this.answer(row)
    return answer?.slice(0, 2400)
  }

  progress(row: Task, targets?: Set<string>) {
    const batch = row.batch
    if (!batch) return
    const items = batch.ids.map((id) => this.rows.get(id))
    if (
      !items.every(
        (i): i is Task =>
          !!i &&
          i.inbox === row.inbox &&
          i.binding === row.binding &&
          i.result !== 'revoked' &&
          (!i.session || !targets || targets.has(i.session)),
      )
    )
      return
    const completed = items.filter((r) => r.result).length
    const waiting = batch.after?.filter((a) =>
      items.some((r) => !r.batch?.followup && r.agent === a && !r.result),
    )
    const retryable =
      completed === items.length &&
      !!row.scope &&
      !!row.session &&
      (row.result === 'failed' || row.result === 'interrupted') &&
      (batch.after ?? []).every((a) =>
        items.some((r) => !r.batch?.followup && r.agent === a && !!this.answer(r)),
      )
    return {
      completed,
      total: items.length,
      waiting,
      after: batch.after,
      canRetry: retryable,
      canStop: !!row.session && this.running.has(row.session) && !row.result,
      prior: batch.attempts?.filter((s) => !targets || targets.has(s)),
      agent: row.agent,
      focus: batch.focus,
    }
  }

  control(source: string, id: string, target: string, action: 'retry' | 'stop', targets: Set<string>) {
    const row = this.rows.get(id)
    ensure(
      row?.batch &&
        row.inbox === source &&
        row.session === target &&
        targets.has(target) &&
        this.valid(row),
      '当前任务已变化或无权操作',
      403,
    )
    const available = this.progress(row, targets)
    if (action === 'stop') {
      ensure(available?.canStop, '当前分工已结束', 409)
      this.runtime.stopPrivateTask(target, '本人已取消这项分析，其他独立分工继续执行。')
      return
    }
    const scope = row.scope
    ensure(available?.canRetry && scope, '请等本组结束，仅失败或中断项可重试', 409)
    const original = this.runtime.index().sessions.find((s) => s.id === target)
    ensure(original?.agent === row.agent && !original.archived, '原会话不可用', 409)
    const msg = this.hub.store.db
      .prepare(
        "SELECT json FROM runtime_messages WHERE session=? AND json_extract(json,'$.role')='user' ORDER BY seq LIMIT 1",
      )
      .get(target)
    const text = msg && JSON.parse(String(msg.json)).text
    ensure(text && hash(text) === scope.textHash, '原任务不匹配', 409)
    const directory = original.directory
    const guard = this.scopeGuard(row, scope, directory, text)
    guard()
    const siblings = row.batch.ids.map((id) => this.rows.get(id)!)
    const revision = row.batch.revision ?? siblings.find((r) => r.batch?.revision)?.batch?.revision
    const dependencies = row.batch.after?.map((agent) => {
      const item = siblings.find((r) => !r.batch?.followup && r.agent === agent)!
      const result = this.dependency(item.id)
      ensure(result, '依赖项不可用', 409)
      return { agent, result, question: row.batch?.followup ? item.batch?.decision?.question : undefined }
    })
    const status = this.runtime.startPrivateTask(
      {
        agent: row.agent,
        model: scope.route,
        directory,
        text,
        review: true,
        sourceOnly: row.task === 'analysis',
        reviewRange: scope.range,
        reviewMrs: scope.pins,
        claudeEffort: scope.effort,
        hooks: () => this.hooks(id),
      },
      guard,
      (session) => {
        const fresh: Task = {
          ...row,
          session,
          result: undefined,
          final: undefined,
          finishedAt: undefined,
          approvedAt: Date.now(),
          batch: {
            ...row.batch!,
            revision,
            proof: undefined,
            attempts: [...(row.batch!.attempts ?? []), target],
          },
        }
        this.rows.put(fresh)
        this.running.set(session, fresh)
        this.hub.changed()
      },
      {
        siblings: new Set(),
        focus: row.batch.focus,
        overview: row.batch.index === 0,
        peers: siblings
          .filter((r) => r.id !== id && r.batch && !r.batch.after?.length)
          .map((r) => r.batch!.focus),
        dependencies: dependencies?.length ? async () => JSON.stringify(dependencies) : undefined,
      },
    )
    ensure(status !== 'busy', '项目正忙，未启动重试', 409)
  }
}
