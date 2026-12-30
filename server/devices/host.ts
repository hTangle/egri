import { gatewayProvider } from '../integration-plugins.ts'
// Runs inside the same native workbench that owns the runtime.lock and the CLI processes.
import { createServer, type Socket } from 'node:net'
import { existsSync, lstatSync, readFileSync, unlinkSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { once } from 'node:events'
import type { Store } from '../store.ts'
import type { Runtime } from '../runtime/manager.ts'
import { ensure, Problem } from '../hub.ts'
import { frames, permit, digest, verified } from './protocol.ts'
import { call, cancel, requiresExecution, type Call, type Payload, type DeviceLine } from './commands.ts'
import { discover, projectIdentity, type LocalProject } from './discover.ts'
import { shareableText } from '../runtime/steps.ts'
import { deviceModelId } from '../model-id.ts'
import { toolStatus, type RemoteMessage, type RemoteApproval } from '../../shared.ts'

const modelFor = (agent: string) => (agent === 'opencode' ? gatewayProvider + '/' : '') + deviceModelId
type Profile = { key: { public: string }; seed: string; projects: LocalProject[]; center: string }
function canForward(req: RemoteApproval) {
  return (
    req.args.length <= 32000 &&
    shareableText(req.tool, req.args) &&
    shareableText('', JSON.stringify(req.questions ?? []))
  )
}
function line(m: RemoteMessage): DeviceLine {
  const raw =
    m.role === 'tool'
      ? [m.step?.name || m.text, m.step && toolStatus[m.step.status], m.step?.approval]
          .filter(Boolean)
          .join(' · ')
      : m.text
  return {
    id: m.id,
    role: m.role,
    time: m.time,
    text: shareableText('', raw) ? raw.slice(0, 300000) : '内容可能含凭据，已隐藏',
    live: m.live,
  }
}
function history(store: Store, id: string, before = Number.MAX_SAFE_INTEGER) {
  const rows: DeviceLine[] = []
  let bytes = 0,
    seq = before
  for (const row of store.db
    .prepare('SELECT seq,json FROM runtime_messages WHERE session=? AND seq<? ORDER BY seq DESC LIMIT 61')
    .iterate(id, before)) {
    const m = line(JSON.parse(String(row.json)))
    bytes += JSON.stringify(m).length
    if (rows.length && (rows.length >= 60 || bytes > 550000)) return { rows: rows.reverse(), before: seq }
    rows.push(m)
    seq = Number(row.seq)
  }
  return { rows: rows.reverse() }
}

export function deviceExecutor(
  home: string,
  store: Store,
  runtime: Runtime,
  p: Profile,
  ids: string[],
  revision: number,
) {
  const peer = digest(p.key.public)
  const ownerFor = (project: string) => peer + ':' + project
  const alias = (project: string, id: string) => digest(JSON.stringify([p.seed, project, id]))
  store.db.exec(
    'CREATE TABLE IF NOT EXISTS device_receipts(job TEXT PRIMARY KEY, digest TEXT NOT NULL, owner TEXT NOT NULL, session TEXT NOT NULL, turn TEXT NOT NULL)',
  )
  const find = (request: Call) => {
    const { project, action } = request
    const chosen = p.projects.find((v) => v.id === project)
    ensure(
      request.revision === revision &&
        chosen?.access &&
        ids.includes(project) &&
        (!requiresExecution(action) || chosen.access === 'execute'),
      '操作超出设备授权',
      403,
    )
    const view = discover(home, p.seed, [chosen], [project])
    ensure(view.projects[0]?.id === project, '项目已移除或目录发生变化', 403)
    const id = action.session ? view.localIds.get(action.session) : undefined
    ensure(!action.session || id, '会话不属于此项目', 403)
    return { id, chosen }
  }
  function perform(request: Call, emit: (p: Payload) => void, active: () => boolean) {
    const { project, action: a } = request
    const owner = ownerFor(project)
    const { id, chosen } = find(request)
    const guard = () => {
      ensure(active(), '设备已断开', 409)
      ensure(
        projectIdentity(chosen.path, p.seed) === project &&
          (chosen.path === home + '-playground' ||
            store.db.prepare('SELECT 1 FROM chosen_projects WHERE id=?').get(chosen.path)),
        '项目已移除或目录发生变化',
        403,
      )
    }
    guard()
    if (a.op === 'send') {
      const hash = digest(JSON.stringify([peer, project, a.session, a.agent, a.text]))
      const prior = store.db.prepare('SELECT digest,session FROM device_receipts WHERE job=?').get(a.job)
      if (prior) {
        ensure(prior.digest === hash, '任务编号已被使用', 409)
        emit({ kind: 'accepted', session: alias(project, String(prior.session)), repeated: true })
        return
      }
      ensure(deviceModelId, '执行设备尚未配置 EGRI_DEVICE_MODEL', 409)
      let result = ''
      runtime.startDeviceTask(
        owner,
        chosen.path,
        a.agent,
        modelFor(a.agent),
        id,
        a.text,
        guard,
        (session, turn) => {
          // Same transaction as the user message and running checkpoint. Never replay a claimed job.
          store.db
            .prepare('INSERT INTO device_receipts VALUES (?,?,?,?,?)')
            .run(a.job, hash, owner, session, turn)
          result = alias(project, session)
        },
      )
      emit({ kind: 'accepted', session: result })
      return
    }
    ensure(id, '会话不存在', 404)
    const local = id
    function state() {
      const v = runtime.deviceState(local, owner)
      ensure(
        v.session.machine === 'local' &&
          v.session.directory === chosen.path &&
          !v.session.dispatchTurn &&
          !v.session.mrReview,
        '会话已变化',
        403,
      )
      return v
    }
    const v = state()
    if (a.op === 'older') {
      emit({ kind: 'older', data: history(store, local, a.before) })
      return
    }
    if (a.op === 'watch') {
      function send() {
        const s = state()
        const writable =
          chosen.access === 'execute' &&
          s.eligible &&
          s.session.model === modelFor(s.session.agent) &&
          (s.session.agent !== 'codex' || s.session.codexGatewayModel === s.session.model)
        const approvals = writable
          ? s.approvals
              .filter(canForward)
              .map(({ id, tool, args, questions }) => ({ id, tool, args, questions }))
          : []
        emit({
          kind: 'snapshot',
          data: {
            ...history(store, local),
            running: s.session.thinking,
            turn: writable ? s.turn : undefined,
            approvals,
            localApproval: s.approvals.length > approvals.length,
            live: s.live.map(line),
            writable,
            model: s.session.model || '',
          },
        })
      }
      send()
      let timer: NodeJS.Timeout | undefined
      const off = runtime.subscribe(local, (m) => {
        if (m?.live && m.role === 'agent') {
          try {
            guard()
            if (state().session.thinking) emit({ kind: 'partial', line: line(m) })
          } catch {
            emit({ kind: 'error', error: '目录权限已变化' })
          }
          return
        }
        if (!timer)
          timer = setTimeout(() => {
            timer = undefined
            try {
              guard()
              send()
            } catch {
              emit({ kind: 'error', error: '会话授权已变化' })
            }
          }, 50)
      })
      return () => {
        clearTimeout(timer)
        off()
      }
    }
    ensure(v.turn && v.turn === a.turn && v.eligible, '当前轮次已变化或不属于此设备授权', 409)
    if (a.op !== 'abort') {
      const req = v.approvals.find((row) => row.id === a.request)
      ensure(req && canForward(req), '审批已过期或不可转发', 409)
    }
    guard()
    const input =
      a.op === 'abort'
        ? { op: 'action', action: 'abort', id }
        : a.op === 'decide'
          ? { op: 'decide', id, request: a.request, allow: a.allow }
          : { op: 'answer', id, request: a.request, answers: a.answers }
    runtime.request(input, guard)
    emit({ kind: 'accepted', session: a.session })
  }
  function revoke(removed: string[]) {
    for (const project of removed) runtime.revokeDeviceTasks(ownerFor(project))
  }
  return { perform, revoke }
}

function attach(socket: Socket, home: string, store: Store, runtime: Runtime) {
  const subscriptions = new Map<string, () => void>()
  let executor: ReturnType<typeof deviceExecutor> | undefined
  const close = () => socket.destroy()
  socket.on('error', close)
  socket.on('close', () => {
    for (const off of subscriptions.values()) off()
  })
  frames(
    socket,
    (raw) => {
      if (!executor) {
        const profile = join(home, 'device-client.json')
        const file = lstatSync(profile)
        ensure(file.isFile() && !(file.mode & 0o077), '不安全的设备身份')
        const p = JSON.parse(readFileSync(profile, 'utf8')) as Profile
        const { challenge, nonce, grant } = raw as { challenge: string; nonce: string; grant: unknown }
        const { signature, ...g } = permit.parse(grant)
        ensure(verified(p.center, [challenge, nonce, digest(p.key.public), g], signature), '无效的中心授权')
        executor = deviceExecutor(home, store, runtime, p, g.ids, g.revision)
        executor.revoke(p.projects.filter((v) => !g.ids.includes(v.id)).map((v) => v.id))
        return
      }
      if ((raw as { type: string }).type === 'revoke') {
        executor.revoke((raw as { removed: string[] }).removed)
        return close()
      }
      const cancelRequest = cancel.safeParse(raw)
      if (cancelRequest.success) {
        const key = cancelRequest.data.key
        subscriptions.get(key)?.()
        subscriptions.delete(key)
        return
      }
      const request = call.parse(raw)
      const emit = (payload: Payload) => {
        if (socket.destroyed) return
        const message = JSON.stringify({ type: 'reply', key: request.key, payload })
        if (socket.writableLength > 4000000 || message.length > 2600000) return void close()
        socket.write(message + '\n')
      }
      try {
        ensure(subscriptions.size < 48 && !subscriptions.has(request.key), '订阅过多')
        const off = executor.perform(request, emit, () => !socket.destroyed)
        if (off) subscriptions.set(request.key, off)
      } catch (e) {
        emit({
          kind: 'error',
          error:
            e instanceof Problem ? e.message.slice(0, 300) : '执行端无法确认结果，请核对会话，未自动重试。',
        })
      }
    },
    close,
  )
}
export async function serveDeviceHost(home: string, store: Store, runtime: Runtime) {
  const path = join(home, 'device.sock')
  if (existsSync(path)) {
    ensure(lstatSync(path).isSocket(), '设备套接字路径已占用')
    unlinkSync(path)
  }
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    attach(socket, home, store, runtime)
  })
  server.listen(path)
  await once(server, 'listening')
  chmodSync(path, 0o600)
  return async () => {
    for (const s of sockets) s.destroy()
    const done = once(server, 'close')
    server.close()
    await done
  }
}
