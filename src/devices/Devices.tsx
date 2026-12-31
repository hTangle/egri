import { dateLocale, tr } from '../i18n.ts'
import { PageState } from '../PageState.tsx'
import { useEffect, useState, type ReactNode } from 'react'
import { Folder, Laptop, RefreshCw, Server } from 'lucide-react'
import { remoteAgents, type RemoteIndex } from '../../shared.ts'
import { Badge, Dialog, useUI } from '../ui.tsx'
import { entries } from '../sessions.ts'
import { PeerThread, secureCenter } from './PeerThread.tsx'
import '../local-skills.css'
import './devices.css'

type Peers = NonNullable<RemoteIndex['peers']>
type Peer = Peers['devices'][number]
type Request = Peers['requests'][number]
const time = (at?: number) =>
  at ? new Date(at).toLocaleString(dateLocale(), { hour12: false }) : tr('尚未同步')
const statuses = {
  get idle() {
    return tr('空闲')
  },
  get paused() {
    return tr('未运行')
  },
  get pending() {
    return tr('待处理')
  },
  get failed() {
    return tr('已中断')
  },
  get running() {
    return tr('执行中')
  },
  get offline() {
    return tr('离线')
  },
}

function Device({ item }: { item: Peer | Request }) {
  const { act, remote, notify } = useUI()
  const peer = 'revision' in item ? item : null
  const [selected, set] = useState<string[]>(peer?.allowed ?? [])
  const [name, rename] = useState(item.name)
  const [code, enter] = useState('')
  const [saving, save] = useState(false)
  const different =
    peer && (peer.allowed.length !== selected.length || selected.some((id) => !peer.allowed.includes(id)))
  async function change(op: string, options: object = {}) {
    const target = peer ? { id: peer.id, revision: peer.revision } : { request: item.id }
    if (
      op === 'revoke' &&
      !window.confirm(tr('撤销「') + item.name + tr('」的连接和全部目录权限？重新接入需要再次配对。'))
    )
      return
    save(true)
    try {
      const result = await act('devices', { op, ...target, ...options })
      if (result) notify(op === 'approve' ? tr('已配对，正在同步目录') : tr('已更新设备'))
    } finally {
      save(false)
      remote.refresh()
    }
  }
  return (
    <fieldset disabled={saving} className="device-card">
      <div className="device-line">
        <Laptop size={20} />
        <strong>{item.name}</strong>
        <Badge state={peer ? (peer.online ? 'ok' : 'gray') : 'warn'}>
          {peer ? (peer.online ? tr('在线') : tr('离线')) : tr('等待配对')}
        </Badge>
        <small>
          {item.os === 'darwin' ? 'macOS' : 'Linux'} {tr('· 设备协议 v1')}
        </small>
      </div>
      <p>{item.agents.map((a) => remoteAgents[a]).join(tr('、')) || tr('未发现可用 CLI')}</p>
      {peer ? (
        <div className="device-line">
          <small>
            {peer.allowed.length} {tr('个授权项目 ·')} {peer.sessions.length} {tr('个会话 · 最近联系')}{' '}
            {time(peer.lastSeen)}
          </small>
        </div>
      ) : null}
      {'fingerprint' in item && (
        <>
          <p>
            {tr('核对 Mac 显示的指纹')} <code>{item.fingerprint}</code>
            {tr('，选择允许同步的项目。请求到')} {time(item.expires)} {tr('失效。')}
          </p>
          <input
            value={code}
            aria-label={tr('配对码')}
            maxLength={8}
            placeholder={tr('输入 Mac 上的 8 位配对码')}
            autoComplete="off"
            onChange={(e) => enter(e.target.value.toUpperCase().trim())}
          />
        </>
      )}
      <div className="device-folders">
        {item.projects.map((p) => (
          <label key={p.id}>
            <input
              type="checkbox"
              checked={selected.includes(p.id)}
              onChange={(e) =>
                set(e.target.checked ? [...selected, p.id] : selected.filter((i) => i !== p.id))
              }
            />
            <Folder size={15} />
            <span>{p.name}</span>
            {p.access && <small>{p.access === 'execute' ? tr('编程 · 默认审批') : tr('查看正文')}</small>}
            {item.projects.some((q) => q.id !== p.id && q.name === p.name) && (
              <small>{p.id.slice(0, 6)}</small>
            )}
            {peer?.allowed.includes(p.id) && (
              <small>
                {peer.online && !peer.visible.includes(p.id)
                  ? tr('不可用')
                  : peer.sessions.filter((s) => s.project === p.id).length + tr(' 个会话')}
              </small>
            )}
          </label>
        ))}
      </div>
      {peer ? (
        <div className="device-line">
          <button
            className="btn primary"
            disabled={!different}
            onClick={() => change('scope', { projects: selected })}
          >
            {tr('保存项目权限')}
          </button>
          <details>
            <summary>{tr('设备设置')}</summary>
            <div className="device-line">
              <input
                aria-label={tr('设备名称')}
                value={name}
                maxLength={48}
                onChange={(e) => rename(e.target.value)}
              />
              <button
                className="btn"
                disabled={!name.trim() || name.trim() === item.name}
                onClick={() => change('rename', { name: name.trim() })}
              >
                {tr('保存名称')}
              </button>
              <button className="btn" onClick={() => change('revoke')}>
                {tr('撤销设备')}
              </button>
            </div>
            <small>
              {tr('指纹')} {peer.id.slice(0, 16)} {tr('· 配对时间')} {time(peer.paired)}
            </small>
          </details>
        </div>
      ) : (
        <div className="device-line">
          <button
            className="btn primary"
            disabled={!selected.length || !/^[A-F0-9]{8}$/.test(code)}
            onClick={() => change('approve', { code, projects: selected })}
          >
            {tr('确认配对')}
          </button>
          <button className="btn" onClick={() => change('reject')}>
            {tr('拒绝')}
          </button>
        </div>
      )}
    </fieldset>
  )
}

export function Devices({ peers }: { peers: Peers }) {
  const { remote, open } = useUI()
  useEffect(() => {
    remote.refresh()
  }, [])
  const online = peers.devices.filter((p) => p.online).length
  return (
    <Dialog title={tr('运行设备')} drawer>
      <div className="body stack devices-panel">
        <div className="between">
          <strong>{tr('中心设备')}</strong>
          <button className="link" onClick={remote.refresh}>
            <RefreshCw size={14} /> {tr('刷新')}
          </button>
        </div>
        {remote.index?.machines.map((m) => (
          <div className="device-line device-card" key={m.id}>
            <Server size={20} />
            <strong>{location.hostname}</strong>
            <Badge state="ok">{tr('在线')}</Badge>
            <small className="grow">
              {m.os} · {m.roots.length} {tr('个项目')}
            </small>
            <button className="btn" onClick={() => open({ type: 'new', device: m.id })}>
              {tr('新建会话')}
            </button>
          </div>
        ))}
        <div className="device-line">
          <strong>{tr('其他设备')}</strong>
          <small>
            {online} / {peers.devices.length} {tr('在线')}
          </small>
        </div>
        <p>
          {tr(
            '默认只共享会话目录。查看正文和执行编程任务需要 Mac 单独授权。允许编程的项目可按原生 CLI 默认权限读写，工具审批只对当前操作生效。',
          )}
        </p>
        {peers.requests.map((r) => (
          <Device key={r.id} item={r} />
        ))}
        {peers.devices.map((p) => (
          <Device key={p.id + '.' + p.revision} item={p} />
        ))}
        <details className="device-card" open={!peers.devices.length && !peers.requests.length}>
          <summary>{tr('连接 Mac')}</summary>
          <p>
            {tr(
              '在 Mac 的工作台项目目录中查看已登记项目。替换用户名和项目路径，可重复指定 --project。保持终端打开，在此核对指纹并配对。',
            )}
          </p>
          <pre>
            npm run device -- projects{'\n'}
            {tr('npm run device -- pair --host 用户名@')}
            {secureCenter ? tr('中心主机') : location.hostname} --port {peers.port}{' '}
            {tr('--name Mac --project /项目绝对路径')}
          </pre>
          <p>
            {tr(
              '查看正文用 --view 代替 --project，允许编程用 --execute。请先启动新版 Mac 本机工作台。敏感操作需从 SSH 转发的本机地址访问中心。',
            )}
          </p>
          {!secureCenter && (
            <pre>
              {tr('ssh -NT -L 127.0.0.1:43280:127.0.0.1:43278 用户名@')}
              {location.hostname}
              {'\n'}http://127.0.0.1:43280
            </pre>
          )}
          <p>
            {tr('网络中断后自动重连。按 Ctrl+C 断开，下次运行')} <code>npm run device -- connect</code>
            {tr('。如需增加候选项目，先撤销设备，在 Mac 运行')} <code>npm run device -- forget</code>{' '}
            {tr('后重新配对。')}
          </p>
        </details>
        {!!peers.events.length && (
          <details className="device-card">
            <summary>{tr('设备操作记录')}</summary>
            {peers.events.map((e, i) => (
              <p key={i}>
                {time(e.at)} · {e.name} · {e.action}
              </p>
            ))}
          </details>
        )}
      </div>
    </Dialog>
  )
}

export function DeviceSummary({ id, menu }: { id: string; menu: ReactNode }) {
  const { data, remote, open } = useUI()
  const row = entries(data, remote.index).find((e) => e.catalog && e.id === id)
  const peer = remote.index?.peers?.devices.find((p) => 'peer:' + p.id === row?.device)
  const project = peer?.projects.find((p) => p.id === row?.directory)
  if (peer && row && project?.access && secureCenter)
    return (
      <PeerThread key={row.id} peer={peer} project={project.id} session={id.split(':')[2]} menu={menu} />
    )
  return (
    <main className="peer-summary">
      <div className="device-line">
        {menu}
        <Laptop size={18} /> {tr('设备目录')} <Badge>{tr('只读')}</Badge>
      </div>
      <section className="device-card stack">
        {row && peer ? (
          <>
            <div className="device-line">
              <strong>{row.machine}</strong>
              <Folder size={16} />
              {row.project}
            </div>
            <h2>{row.title}</h2>
            <div className="device-line">
              <Badge state={peer.online ? 'ok' : 'gray'}>
                {peer.online && row.awaitingAnswer ? tr('待回答') : statuses[row.state]}
              </Badge>
              {row.agent && remoteAgents[row.agent]}
              {row.archived && tr(' · 已归档')}
              <small>
                {tr('更新于')} {time(row.updated)}
              </small>
            </div>
            {!peer.online && (
              <p>
                {tr('设备离线，显示最后一次同步的目录。最近联系')} {time(peer.lastSeen)}
                {tr('。')}
              </p>
            )}
            <p>
              {project?.access
                ? tr('请从 SSH 转发的本机地址访问中心。连接方法见「管理设备 → 连接 Mac」。')
                : tr('当前仅共享会话目录。请在原设备继续，或重新配对并开放正文。')}
            </p>
          </>
        ) : remote.error ? (
          <PageState kind="error" title={tr('连接异常，请刷新设备列表')} action={remote.refresh} />
        ) : remote.index ? (
          <PageState kind="locked" title={tr('会话不在当前授权目录内，或设备尚未同步。')} />
        ) : (
          <PageState title={tr('正在读取设备目录…')} />
        )}
        <div>
          <button className="btn" onClick={() => open({ type: 'workers' })}>
            {tr('管理设备')}
          </button>
        </div>
      </section>
    </main>
  )
}
