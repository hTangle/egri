import { ensure } from '../hub.ts'
import type { Store } from '../store.ts'
import { advanceWork, checkWork, queueWork } from '../work.ts'
import type { FollowUp, RemoteSession } from '../../shared.ts'
import type { PrivateEgri } from './private.ts'
import type { FollowUps, SteerRequest } from './queue.ts'
import type { Turn } from './turn.ts'
import { manualCompact, manualPlan } from '../../shared.ts'

type Insertion = {
  session: RemoteSession
  running?: { id: string; permission: string; turn: Turn }
  queue: FollowUps
  store: Store
  channels?: PrivateEgri
  request: SteerRequest
  authorize: () => void
  route: () => string
  refresh: () => void
  record: (item: FollowUp, sync: boolean) => void
}

export function insertQueued({
  session: s,
  running,
  queue,
  store,
  channels,
  request: a,
  authorize,
  route,
  refresh,
  record,
}: Insertion) {
  const { id } = s
  const { item } = queue.select(a)
  ensure(!manualCompact(s.agent, item.text), '手动压缩需要单独执行，请按顺序排队')
  ensure(!manualPlan(s.agent, item.text), '计划模式需要单独执行，请按顺序排队')
  ensure(
    running &&
      running.id === a.turn &&
      !running.turn.stopped &&
      !running.turn.steering.busy &&
      running.turn.steering.mode &&
      s.thinking &&
      s.nativeId,
    '当前轮次已变化或暂不支持插入，请刷新',
    409,
  )
  ensure((s.permission === 'full-access') === !!a.fullAccess, '会话权限已变化，请核对后再发送', 409)
  ensure(!item.imageIds?.length || s.agent === 'codex', '该 Agent 仅支持追加文字，图片请按顺序排队', 409)
  const destination = route()
  const refs = queueWork(store, item.id)
  function validate(permission: string) {
    authorize()
    ensure(route() === destination, '同步目标已变化，请核对后再发送', 409)
    if (item.source) ensure(channels?.bound(id, item.source), '原私聊绑定已失效', 403)
    const expected = item.source ? channels?.permission(id, s.permission, item.source) : s.permission
    ensure(
      expected === permission && (running?.turn.reportedPermission ?? permission) === permission,
      '消息与本轮权限不同，请按顺序排队',
      403,
    )
    ensure(!store.ledger.budget('*').paused && !store.ledger.budget('dev').paused, '已暂停开发调用', 429)
    checkWork(store, id, refs, destination)
  }
  validate(running.permission)
  store.images.checkAvailable(id, item.imageIds)
  queue.reserve(a)
  running.turn.steering.begin(
    item.id,
    () => {
      // Recheck the caller and destination immediately before writing.
      validate(running.permission)
      const images = store.images.load(id, item.imageIds)
      queue.sending(id, item.id)
      refresh()
      return { id: item.id, text: item.text, images }
    },
    (result) => {
      try {
        store.transaction(() => {
          queue.settle(id, item.id, result)
          if (result !== 'accepted') return
          advanceWork(store, id, refs, { state: 'started', turn: a.turn }, destination)
          record(item, route() === destination)
        })
        if (result === 'accepted') channels?.startQueued(id, item.id)
      } catch {
        // The CLI may have accepted the instruction even if local persistence failed.
        queue.settle(id, item.id, 'unknown')
      }
      refresh()
    },
  )
  refresh()
  return { ok: true, steering: true }
}
