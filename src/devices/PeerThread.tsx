import { dateLocale, tr } from '../i18n.ts'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Laptop, ShieldCheck, Square } from 'lucide-react'
import { remoteAgents, type RemoteIndex } from '../../shared.ts'
import type { Action, Payload, DeviceSnapshot, DeviceLine, Target } from '../../server/devices/commands.ts'
import { useReturnPosition } from '../workspace-update.ts'
import { useInputHistory } from '../useInputHistory.ts'
import { useDraft } from '../ThreadUI.tsx'
import { Dialog, Badge, useUI } from '../ui.tsx'
import { Text } from '../Chat.tsx'
import { QuestionCard } from '../QuestionCard.tsx'
import './peer-thread.css'

type Peer = NonNullable<RemoteIndex['peers']>['devices'][number]
export const secureCenter = ['localhost', '127.0.0.1'].includes(location.hostname)
function target(peer: Peer, project: string): Target {
  if (!peer.online || !peer.epoch || !peer.visible.includes(project))
    throw Error(tr('设备离线或目录不可用'))
  return { peer: peer.id, revision: peer.revision, epoch: peer.epoch, project }
}
async function invoke(peer: Peer, project: string, action: Action) {
  const res = await fetch('/api/devices/action', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ target: target(peer, project), action }),
    signal: AbortSignal.timeout(18000),
  })
  const result = await res.json()
  if (!res.ok) throw Error(tr(result.error || '操作失败'))
  return result as Payload
}

function Composer({
  peer,
  project,
  agent,
  session,
  sent,
  blocked,
  after,
}: {
  peer: Peer
  project: string
  agent: Peer['agents'][number]
  session?: string
  sent?: () => string[]
  blocked: boolean
  after: (id: string) => void
}) {
  const [local, change] = useState('')
  const draft = useDraft('remote/peer:' + peer.id + ':' + session)
  const [text, set] = session ? draft : ([local, change] as const)
  const history = useInputHistory(sent ?? (() => []), set)
  const [error, warn] = useState('')
  const [busy, save] = useState(false)
  const job = useRef<{ key: string; id: string } | null>(null)
  const ref = useRef(false)
  async function submit() {
    if (!text.trim() || blocked || ref.current) return
    ref.current = true
    save(true)
    warn('')
    const key = JSON.stringify([peer.id, project, session, agent, text.trim()])
    try {
      // A dropped response may unmount the form. Keep only a digest and the job ID in this tab.
      const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))
      const receipt = 'egri.device.job.' + btoa(String.fromCharCode(...new Uint8Array(hash)))
      if (job.current?.key !== key) {
        let prior: string | null = null
        try {
          prior = sessionStorage.getItem(receipt)
        } catch {
          /* Private browsing may disable storage. */
        }
        job.current = { key, id: prior || crypto.randomUUID() }
      }
      try {
        sessionStorage.setItem(receipt, job.current.id)
      } catch {
        /* In-memory retry still works. */
      }
      const r = await invoke(peer, project, { op: 'send', agent, session, text, job: job.current.id })
      if (r.kind !== 'accepted') throw Error(tr('请核对原会话'))
      try {
        sessionStorage.removeItem(receipt)
      } catch {
        /* No persisted receipt. */
      }
      job.current = null
      set('')
      after(r.session)
    } catch (e) {
      warn(
        e instanceof Error && e.name === 'Error'
          ? e.message
          : tr('连接异常，执行结果待核对。未自动重发，原文重试沿用任务编号。'),
      )
    } finally {
      save(false)
      ref.current = false
    }
  }
  return (
    <form
      className="peer-compose"
      data-update-blocked={busy}
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      <textarea
        rows={3}
        placeholder={tr('发送到 ') + peer.name + ' · ' + remoteAgents[agent]}
        aria-label={tr('跨设备任务')}
        maxLength={32000}
        value={text}
        disabled={busy}
        onBlur={history.reset}
        onChange={(e) => {
          history.reset()
          set(e.target.value)
        }}
        onKeyDown={(e) => {
          if (history.navigate(e)) return
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault()
            void submit()
          }
        }}
      />
      <div className="between">
        <small>
          <ShieldCheck size={14} /> {tr('默认审批 · 由执行设备指定模型')}
        </small>
        <button className="btn primary" disabled={busy || blocked || !text.trim()}>
          {busy ? tr('正在确认…') : tr('发送任务')}
        </button>
      </div>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </form>
  )
}

export function PeerStart({
  peer,
  directory,
  back,
}: {
  peer?: Peer
  directory?: string
  back: () => void
}) {
  const { remote, selectRemote } = useUI()
  const choices = peer?.projects.filter((v) => peer.allowed.includes(v.id) && v.access === 'execute') ?? []
  const [selected, pick] = useState(choices.find((p) => p.id === directory)?.id ?? choices[0]?.id)
  const [agent, choose] = useState(peer?.agents[0])
  const project = choices.find((p) => p.id === selected)
  return (
    <Dialog title={tr('新建跨设备会话')}>
      <div className="body stack">
        <div className="between">
          <strong>{peer?.name ?? tr('设备不可用')}</strong>
          <button className="link" onClick={back}>
            {tr('切换设备')}
          </button>
        </div>
        {!secureCenter ? (
          <p>{tr('请从 SSH 本机转发地址进入工作台。在「运行设备 → 连接 Mac」查看连接命令。')}</p>
        ) : !peer?.online ? (
          <p>{tr('设备离线，连接后才能发起任务。')}</p>
        ) : (
          <>
            <label>
              {tr('工作目录')}
              <select
                aria-label={tr('远端项目')}
                value={selected ?? ''}
                onChange={(e) => pick(e.target.value)}
              >
                {choices.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} · {p.id.slice(0, 6)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Code Agent
              <select
                aria-label={tr('远端 Agent')}
                value={agent}
                onChange={(e) => choose(e.target.value as typeof agent)}
              >
                {peer.agents.map((a) => (
                  <option key={a} value={a}>
                    {remoteAgents[a]}
                  </option>
                ))}
              </select>
            </label>
            {project && agent && peer.visible.includes(project.id) ? (
              <Composer
                peer={peer}
                project={project.id}
                agent={agent}
                blocked={false}
                after={(id) => {
                  remote.refresh()
                  selectRemote('peer:' + peer.id + ':' + id)
                }}
              />
            ) : (
              <p>{tr('当前没有可用的项目或 Agent。')}</p>
            )}
          </>
        )}
      </div>
    </Dialog>
  )
}

export function PeerThread({
  peer,
  project,
  session,
  menu,
}: {
  peer: Peer
  project: string
  session: string
  menu: ReactNode
}) {
  const { remote, open, notify, returnView } = useUI()
  const item = peer.sessions.find((s) => s.id === session)!
  const [view, update] = useState<DeviceSnapshot>()
  const [past, prepend] = useState<DeviceLine[]>([])
  const [before, setBefore] = useState<number>()
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const [retry, reload] = useState(0)
  const scroll = useRef<HTMLDivElement>(null)
  const bottom = useRef(true)
  const active = useRef(false)
  const epoch = peer.epoch
  const [latest, connected] = useState<string>()
  const current = peer.online && latest === epoch && !!epoch ? view : undefined
  useEffect(() => {
    update(undefined)
    connected(undefined)
    prepend([])
    setBefore(undefined)
    if (!epoch || !peer.online) {
      setStatus(tr('设备离线，重连后恢复会话。任务不会自动重发。'))
      return
    }
    setStatus(tr('正在读取远端会话…'))
    const qs = new URLSearchParams({
      session,
      project,
      peer: peer.id,
      revision: String(peer.revision),
      epoch,
    })
    const source = new EventSource('/api/devices/stream?' + qs)
    let stopped = false,
      first = true
    source.onmessage = (e) => {
      if (stopped) return
      const msg = JSON.parse(e.data) as Payload
      if (msg.kind === 'error') {
        setStatus(msg.error)
        connected(undefined)
        source.close()
        remote.refresh()
      } else if (msg.kind === 'snapshot') {
        setStatus('')
        connected(epoch)
        if (first) {
          setBefore(msg.data.before)
          first = false
        }
        update((v) => {
          if (!v) return msg.data
          const saved = msg.data.rows
          const retained = v.rows.filter((m) => !saved.some((n) => n.id === m.id))
          return { ...msg.data, rows: [...retained, ...saved] }
        })
      } else if (msg.kind === 'partial') {
        update((v) => v && { ...v, live: [...v.live.filter((m) => m.id !== msg.line.id), msg.line] })
      }
    }
    source.onerror = () => {
      if (!stopped) {
        connected(undefined)
        setStatus(tr('连接已断开，正在核对设备状态…'))
        remote.refresh()
      }
    }
    return () => {
      stopped = true
      source.close()
    }
  }, [epoch, peer.online, peer.id, peer.revision, project, session, retry])
  useLayoutEffect(() => {
    if (scroll.current && bottom.current) scroll.current.scrollTop = scroll.current.scrollHeight
  }, [current])
  async function run(op: string, input?: object) {
    if (!current || active.current) return false
    active.current = true
    setBusy(true)
    try {
      const p = await invoke(peer, project, {
        op,
        session,
        ...(op === 'older' ? { before } : { turn: current.turn }),
        ...input,
      } as Action)
      if (op === 'older' && p.kind === 'older') {
        const size = scroll.current?.scrollHeight ?? 0
        bottom.current = false
        prepend((prev) => [...p.data.rows, ...prev])
        setBefore(p.data.before)
        requestAnimationFrame(() => {
          if (scroll.current) scroll.current.scrollTop += scroll.current.scrollHeight - size
        })
      }
      return true
    } catch (e) {
      notify(e instanceof Error ? e.message : tr('请重新核对状态'))
      reload((n) => n + 1)
      return false
    } finally {
      active.current = false
      setBusy(false)
    }
  }
  const folder = peer.projects.find((p) => p.id === project)!
  const projectName = peer.projects.some((p) => p.id !== project && p.name === folder.name)
    ? folder.name + ' · ' + project.slice(0, 6)
    : folder.name
  const pending = !!current?.approvals.length || current?.localApproval
  const rows = current ? [...past, ...current.rows, ...current.live] : []
  const thread = 'remote/peer:' + peer.id + ':' + session
  useReturnPosition(returnView, current && thread, scroll, bottom)
  return (
    <main className="peer-thread">
      <header className="device-line">
        {menu}
        <Laptop size={18} />
        <strong>
          {peer.name} / {projectName}
        </strong>
        <span>{remoteAgents[item.agent]}</span>
        <Badge state={peer.online ? 'ok' : 'gray'}>
          {!peer.online
            ? tr('离线')
            : pending
              ? tr('待处理')
              : current?.running
                ? tr('执行中')
                : current?.writable
                  ? tr('默认审批')
                  : tr('只读')}
        </Badge>
        <button className="link" onClick={() => open({ type: 'workers' })}>
          {tr('管理设备')}
        </button>
      </header>
      <div
        className="peer-history"
        data-update-thread={thread}
        data-update-blocked={!current || current.running || busy || pending || past.length > 0}
        ref={scroll}
        onScroll={(e) => {
          const el = e.currentTarget
          bottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
        }}
      >
        <section>
          <h3>{item.title}</h3>
          {status && (
            <div role="status">
              {status}{' '}
              <button
                className="link"
                onClick={() => {
                  remote.refresh()
                  reload((n) => n + 1)
                }}
              >
                {tr('重新连接')}
              </button>
            </div>
          )}
          {current && !!before && (
            <button className="link" disabled={busy} onClick={() => run('older')}>
              {tr('加载更早消息')}
            </button>
          )}
          {current && !rows.length && <p>{tr('暂无消息')}</p>}
          {rows.map((row) => (
            <article
              key={row.id}
              data-turn-id={row.id}
              data-role={row.role}
              data-live={row.live || undefined}
            >
              {row.role === 'agent' && (
                <div className="peer-byline">
                  <strong>{remoteAgents[item.agent]}</strong>
                  <time>
                    {new Date(row.time).toLocaleTimeString(dateLocale(), {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </time>
                  {row.live && <span>{tr('正在回复…')}</span>}
                </div>
              )}
              {row.role === 'agent' ? <Text>{row.text}</Text> : row.text}
            </article>
          ))}
        </section>
      </div>
      <footer>
        {current?.localApproval && <p role="status">{tr('有请求需要在 Mac 本机核对，请在原设备处理。')}</p>}
        {current?.approvals.map((a) =>
          a.questions ? (
            <QuestionCard key={a.id} id={a.id} questions={a.questions} busy={busy} invoke={run} />
          ) : (
            <section className="peer-approval" key={a.id}>
              <strong>
                {tr('工具审批 ·')} {a.tool}
              </strong>
              <p>
                {peer.name} · {projectName} · {remoteAgents[item.agent]}
              </p>
              <pre>{a.args}</pre>
              <div className="device-line">
                {[true, false].map((allow) => (
                  <button
                    className={allow ? 'btn primary' : 'btn'}
                    disabled={busy}
                    key={String(allow)}
                    onClick={() => run('decide', { request: a.id, allow })}
                  >
                    {allow ? tr('允许一次') : tr('拒绝')}
                  </button>
                ))}
              </div>
            </section>
          ),
        )}
        {current?.turn && (
          <div className="between">
            <span>{pending ? tr('等待确认 · ') + peer.name : tr('正在 ') + peer.name + tr(' 执行')}</span>
            <button className="btn" disabled={busy} onClick={() => run('abort')}>
              <Square size={14} />
              {tr('停止任务')}
            </button>
          </div>
        )}
        {folder.access === 'execute' && current?.writable ? (
          <Composer
            key={peer.id + ':' + session}
            sent={() => rows.filter((row) => row.role === 'user' && !row.live).map((row) => row.text)}
            peer={peer}
            project={project}
            session={session}
            agent={item.agent}
            blocked={current.running || busy}
            after={() => {
              bottom.current = true
              remote.refresh()
            }}
          />
        ) : (
          current && <p>{tr('仅查看正文 · 如需编程，请从设备的授权项目中新建会话。')}</p>
        )}
      </footer>
    </main>
  )
}
