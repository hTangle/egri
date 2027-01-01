import { turnUsage } from './work-progress.ts'
import type { Store } from './store.ts'
import { key, hash } from './store.ts'
import { ensure } from './hub.ts'
import type { RemoteSession } from '../shared.ts'
import { redactChat } from './runtime/chat-redaction.ts'

export type Work = {
  id: string
  revision: string
  created: number
  target: string
  source?: string
  task?: string
  answer?: string
  group?: string
  bot: string
  epoch?: string
  route: string
  state: 'draft' | 'queued' | 'started' | 'removed'
  turn?: string
  item?: string
  note?: string
  reply?: string
  returnedAt?: number
  automatic?: boolean
  blocker?: string
  blockerReason?: import('./runtime/development.ts').FollowUpReason
  closed?: boolean
  changedAt?: number
  resumedAt?: number
  paused?: boolean
  stage?: 'develop' | 'verify'
  previous?: {
    turn: string
    stage: 'develop' | 'verify'
    verification?: 'passed' | 'failed'
    note?: string
    reply?: string
  }[]
  verification?: 'passed' | 'failed'
}
export const routeKey = (s: Pick<RemoteSession, 'links' | 'feishuAccess'>) =>
  hash(JSON.stringify([s.links, s.feishuAccess?.revision]))
export function addWork(
  store: Store,
  fields: Pick<Work, 'source' | 'task' | 'answer' | 'bot' | 'epoch' | 'target' | 'route' | 'group'>,
) {
  const row: Work = { ...fields, id: key(), created: Date.now(), state: 'draft', revision: key() }
  store.work.put(row)
  return row.id
}
export function available(store: Store, w: Work) {
  const bot = store.bots.get(w.bot)
  if (!bot?.enabled) return false
  if (w.group) return true
  const s = w.source && store.sessions.get(w.source)
  return !!(
    s &&
    s.owner === 'admin' &&
    !s.archived &&
    s.bot === w.bot &&
    s.codeVersion === w.epoch &&
    (!w.answer ||
      !store.db
        .prepare(
          "SELECT 1 FROM messages WHERE session=? AND seq IN (SELECT seq FROM team_retired) AND json_extract(json,'$.id')=?",
        )
        .get(s.id, w.answer)) &&
    !s.groupRoom &&
    !s.groupOrigin &&
    !s.links.some((l) => l.group) &&
    (!w.task || s.tasks?.some((t) => t.id === w.task))
  )
}
export function advanceWork(
  store: Store,
  id: string,
  ids: string[] | undefined,
  next: Pick<Work, 'state' | 'turn' | 'item'>,
  route?: string,
) {
  const rows = checkWork(store, id, ids, route, next.state === 'removed')
  for (const w of rows) store.work.put({ ...w, ...next, revision: key() })
}
export function checkWork(
  store: Store,
  id: string,
  ids: string[] | undefined,
  route: string | undefined,
  removing = false,
) {
  return (ids ?? []).map((ref) => {
    const w = store.work.get(ref)
    ensure(w && w.target === id && (w.state === 'draft' || w.state === 'queued'), '交接记录已变化', 409)
    if (!removing) {
      ensure(
        available(store, w) && w.route === route,
        '原任务、授权或同步目标已变化，请移除后重新转交',
        409,
      )
      if (w.task)
        ensure(
          !store.sessions.get(w.source!)?.tasks?.find((t) => t.id === w.task)?.done,
          '原任务已完成，请重新核对',
          409,
        )
    }
    return w
  })
}
export function queueWork(store: Store, item: string) {
  return store.db
    .prepare(
      "SELECT id FROM work_links WHERE json_extract(json,'$.item')=? AND json_extract(json,'$.state')='queued'",
    )
    .all(item)
    .map((r) => String(r.id))
}
// Project a single turn. No tool parameters, adjacent turns or transcript are copied into bot memory.
export function workStatus(store: Store, w: Work) {
  const call = w.turn ? turnUsage(store, w.target, w.turn) : undefined
  const approvals = w.turn
    ? store.db
        .prepare(
          'SELECT source,result FROM runtime_approval_audit WHERE session=? AND turn=? ORDER BY created',
        )
        .all(w.target, w.turn)
    : []
  return { state: call?.state ?? w.state, approvals }
}
export function workAnswer(store: Store, w: Work) {
  if (!w.turn || workStatus(store, w).state !== 'done') return
  return turnAnswer(store, { target: w.target, turn: w.turn })
}
export function turnAnswer(store: Store, w: { target: string; turn: string }, hideLabels = false) {
  const first = store.db
    .prepare("SELECT seq FROM runtime_messages WHERE session=? AND json_extract(json,'$.id')=?")
    .get(w.target, w.turn)
  if (!first) return
  const answer = store.db
    .prepare(
      `SELECT json_extract(json,'$.text') AS text FROM runtime_messages WHERE session=? AND seq>?
  AND json_extract(json,'$.role')='agent' AND seq<coalesce((SELECT min(seq) FROM runtime_messages WHERE session=? AND seq>? AND json_extract(json,'$.role')='user' AND json_extract(json,'$.steeredInto') IS NULL),9223372036854775807)
  ORDER BY seq DESC LIMIT 1`,
    )
    .get(w.target, first.seq, w.target, first.seq)
  if (typeof answer?.text !== 'string') return
  return redactChat(answer.text, hideLabels).slice(0, 12000)
}
