import { tr } from './i18n.ts'
import { lazyPanel } from './PanelBoundary.tsx'
import { PageState } from './PageState.tsx'
import {
  Suspense,
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  type ComponentProps,
  type ReactNode,
} from 'react'
import {
  ArrowLeft,
  ChevronRight,
  Clock,
  Copy,
  FileCode2,
  Folder,
  GitBranch,
  GitFork,
  Link2,
  RefreshCw,
} from 'lucide-react'
import {
  modelPattern,
  agentName,
  isAcpPlugin,
  remoteAgents,
  nativeAgents,
  remoteEfforts,
  effortNames,
  permissions,
  nativePermissions,
  runtimePermissionLabel,
  platformNames,
  platforms,
} from '../shared.ts'
import type {
  PluginInfo,
  AcpAgent,
  RemoteSession,
  RemoteAgent,
  RemoteFiles,
  RemoteMachine,
  RemoteCatalog,
  Effort,
} from '../shared.ts'
import type { NewSessionOptions } from './ui.tsx'
import { Brand, CopyButton, useUI } from './ui.tsx'
import { useSessionCatalog, errorMessage as message } from './remote.ts'
import { TopicSync } from './TopicSync.tsx'
import { ModelPicker } from './ModelPicker.tsx'
import { launchPreferences, rememberLaunch } from './launch-preferences.ts'
import { projectImage, prototypeFile } from '../shared.ts'
import type { FileLink } from './project-links.ts'
import { AgentIcon as Icon } from './Inbox.tsx'
const NativeHistory = lazyPanel(() => import('./NativeHistory.tsx'), 'NativeHistory')
const pluginExample = JSON.stringify(
  {
    protocol: 'acp',
    name: 'My Agent',
    command: '/path/to/agent',
    args: ['acp'],
  },
  null,
  2,
)
export type Invoke = (op: string, input?: object) => Promise<boolean>
export const effortName = (level: string) => tr(effortNames[level as Effort]) || level || tr('默认')
export type Controls = { busy: boolean; invoke: Invoke }

export function changeOption(invoke: Invoke, field: string, value: string) {
  const full = field === 'permission' && value === 'full-access'
  return invoke('change', { field, value, ...(full ? { confirmFullAccess: true } : {}) })
}

function CompactModelPicker(
  props: Pick<ComponentProps<typeof ModelPicker>, 'catalog' | 'selected' | 'locked' | 'select' | 'action'>,
) {
  return <ModelPicker {...props} label={tr('压缩模型')} defaultLabel={tr('跟随主模型')} allowCustom />
}

export function NewRemote({
  machine,
  lock,
  initial,
  children,
}: {
  machine: RemoteMachine
  lock: (v: boolean) => void
  initial?: NewSessionOptions
  children: ReactNode
}) {
  const { notify, selectRemote, remote, data } = useUI()
  const [preferences] = useState(() => launchPreferences(data, machine, remote.index?.sessions ?? []))
  const [busy, setBusy] = useState(false)
  const [history, showHistory] = useState(!!initial?.history)
  const [importError, setImportError] = useState('')
  const active = useRef(true)
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  async function launch(op: 'spawn' | 'importNative', input: object) {
    if (busy) return
    setImportError('')
    setBusy(true)
    lock(true)
    try {
      const result = await remote.api.request<{ id: string }>(op, input)
      if (op === 'spawn') {
        rememberLaunch(data, machine.id, result.id)
        if (data.runtime && agent === 'claude') rememberLaunch(data, machine.id, result.id, 'compact')
      }
      remote.refresh()
      if (active.current) selectRemote(result.id)
      else notify(tr('新会话已加入会话列表'))
    } catch (e) {
      if (op === 'importNative' && active.current) setImportError(message(e))
      else notify(message(e))
    } finally {
      setBusy(false)
      lock(false)
    }
  }
  const manual = data.runtime && machine.canEnterProject
  const [directory, path] = useState(initial?.directory ?? preferences.directory ?? machine.roots[0] ?? '')
  const [pathError, setPathError] = useState('')
  const [picked, remember] = useState('')
  const roots = picked && !machine.roots.includes(picked) ? [...machine.roots, picked] : machine.roots
  async function chooseProject(input?: string) {
    if (busy) return
    setPathError('')
    setBusy(true)
    lock(true)
    try {
      const { directory } = input
        ? await remote.api.request<{ directory: string }>('addProject', { directory: input })
        : await remote.api.request<{ directory?: string }>('chooseProject')
      if (!directory) return
      remote.refresh()
      if (active.current) {
        if (!input) showHistory(false)
        if (input && agent) adding.current = { directory, agent }
        remember(directory)
        path(directory)
        return directory
      }
    } catch (e) {
      if (input) setPathError(message(e))
      else notify(message(e))
    } finally {
      setBusy(false)
      lock(false)
    }
  }
  const [available, setAvailable] = useState<RemoteAgent[]>()
  const [plugins, setPlugins] = useState<Partial<Record<AcpAgent, PluginInfo>>>({})
  const [issues, setIssues] = useState<string[]>([])
  const [pluginDir, setPluginDir] = useState('')
  const [scan, rescan] = useState(0)
  const [selectedAgent, change] = useState<RemoteAgent>()
  const [worktree, fork] = useState(false)
  const [error, fail] = useState('')
  const [model, setModel] = useState('')
  const [compactModel, setCompactModel] = useState('')
  const [permission, setPermission] = useState('default')
  const [effort, setEffort] = useState('')
  const [catalog, setCatalog] = useState<RemoteCatalog>({ models: [] })
  const [modelStatus, setModelStatus] = useState('')
  const [probeDirectory, probeModels] = useState('')
  const adding = useRef<{ directory: string; agent: RemoteAgent } | undefined>(undefined)
  const root = roots.includes(directory) ? directory : !directory && !manual ? roots[0] : undefined
  const choices = initial?.history ? available?.filter((a) => nativeAgents.some((n) => n === a)) : available
  const preferred = initial?.history ? initial.agent : (preferences.agent(root) ?? initial?.agent)
  const agent = selectedAgent ?? choices?.find((a) => a === preferred) ?? choices?.[0] ?? available?.[0]
  const plugin = isAcpPlugin(agent) ? plugins[agent] : undefined
  const pending = manual && !root ? directory.trim() : ''
  function editDirectory(value: string) {
    adding.current = undefined
    if (directory !== value) setCompactModel('')
    setPathError('')
    path(value)
  }
  const canImport = !data.demo && agent && root && nativeAgents.some((a) => a === agent)
  const browsing = !!canImport && history
  // OpenCode's ACP model probe creates a session. Don't trigger it when browsing history.
  const deferModels = !data.runtime && agent === 'opencode' && probeDirectory !== root
  useEffect(() => {
    let alive = true
    setAvailable(undefined)
    change(undefined)
    fail('')
    if (machine)
      remote.api
        .request<{
          agents: RemoteAgent[]
          plugins?: typeof plugins
          issues?: string[]
          pluginDir?: string
        }>('agents', {
          id: machine.id,
        })
        .then((r) => {
          if (!alive) return
          setAvailable(r.agents)
          setPlugins(r.plugins ?? {})
          setIssues(r.issues ?? [])
          setPluginDir(r.pluginDir || '')
        })
        .catch((e) => {
          if (alive) fail(message(e))
        })
    return () => {
      alive = false
    }
  }, [machine?.id, scan])
  useLayoutEffect(() => {
    setCatalog({ models: [] })
    setImportError('')
    if (root && adding.current?.directory === root && agent === adding.current.agent) {
      adding.current = undefined
      return
    }
    const saved = preferences.settings(agent, root)
    setModel(saved.model)
    setCompactModel(saved.compactModel)
    setPermission(saved.permission)
    setEffort(saved.effort)
  }, [agent, root])
  useEffect(() => {
    setModelStatus('')
    if (!agent || !root || !machine || browsing || deferModels) return
    const ctrl = new AbortController()
    setModelStatus(tr('正在读取设备模型…'))
    remote.api
      .request<RemoteCatalog>('machineModels', { agent, id: machine.id, directory: root }, ctrl.signal)
      .then((r) => {
        if (ctrl.signal.aborted) return
        setCatalog(r)
        setModelStatus(r.models.length ? '' : tr('设备未返回模型列表，可直接输入模型 ID'))
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setModelStatus(tr('模型发现失败，可直接输入模型 ID'))
      })
    return () => ctrl.abort()
  }, [machine?.id, agent, root, browsing, deferModels, remote.api])
  const levels = remoteEfforts(agent, catalog, model)
  const configured = catalog.models.find((m) => m.id === model)?.configured
  useEffect(() => {
    if (!data.runtime || agent !== 'claude' || !root || browsing || !configured || levels.length) return
    const ctrl = new AbortController()
    remote.api
      .request<RemoteCatalog>(
        'machineModels',
        { agent, id: machine.id, directory: root, model },
        ctrl.signal,
      )
      .then((r) => {
        if (!ctrl.signal.aborted) setCatalog(r)
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setModelStatus(tr('暂时无法确认该模型的思考强度'))
      })
    return () => ctrl.abort()
  }, [agent, root, browsing, configured, model, levels.length, remote.api])
  const selectedEffort = levels.includes(effort) || (data.runtime && !levels.length) ? effort : ''
  const fullAccess = data.runtime && !plugin && permission === 'full-access'
  return (
    <form
      className="launch-form"
      onSubmit={async (e) => {
        e.preventDefault()
        if (busy || browsing || !agent) return
        const target = root ?? (pending && (await chooseProject(pending)))
        if (!target || (!root && history)) return
        void launch('spawn', {
          ...(data.runtime
            ? { permission, confirmFullAccess: permission === 'full-access' ? true : undefined }
            : {}),
          id: machine.id,
          directory: target,
          agent,
          pluginRevision: plugin?.revision,
          worktree,
          model: model.trim() || undefined,
          compactModel: data.runtime && agent === 'claude' && compactModel ? compactModel : undefined,
          effort: selectedEffort || undefined,
        })
      }}
    >
      <div className="body stack tool-view">
        {children}
        <div className="between">
          <label htmlFor="work-directory">{tr('工作目录')}</label>
          {machine.canPickProject && (
            <button className="link" type="button" disabled={busy} onClick={() => void chooseProject()}>
              <Folder size={15} /> {tr('添加本机目录')}
            </button>
          )}
          {pending && (
            <button
              className="link"
              type="button"
              disabled={busy}
              onClick={() => void chooseProject(pending)}
            >
              {tr('添加目录')}
            </button>
          )}
        </div>
        {manual ? (
          <div className="server-directory">
            <div>
              <input
                id="work-directory"
                autoFocus={initial?.directory === ''}
                autoComplete="off"
                spellCheck={false}
                autoCapitalize="none"
                maxLength={4096}
                placeholder={tr('输入服务器路径，如 ~/work/my-app')}
                aria-describedby="directory-note"
                aria-invalid={!!pathError}
                disabled={busy}
                value={directory}
                onFocus={(e) => {
                  if (root) e.target.select()
                }}
                onChange={(e) => editDirectory(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    if (pending) void chooseProject(pending)
                  }
                }}
              />
              {!!roots.length && (
                <select
                  aria-label={tr('已添加的目录')}
                  disabled={busy}
                  value=""
                  onChange={(e) => editDirectory(e.target.value)}
                >
                  <option value="" disabled>
                    {tr('已有目录')}
                  </option>
                  {roots.map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
              )}
            </div>
            <small id="directory-note" role={pathError ? 'alert' : undefined}>
              {pathError ||
                (pending
                  ? tr('按回车添加并读取模型，也可直接启动会话。')
                  : tr('填写服务器上已存在的目录，支持绝对路径和 ~/。'))}
            </small>
          </div>
        ) : (
          <select
            id="work-directory"
            disabled={busy}
            value={root || ''}
            onChange={(e) => path(e.target.value)}
          >
            {!root && (
              <option value="" disabled>
                {tr('请重新选择工作目录')}
              </option>
            )}
            {roots.map((r) => (
              <option key={r}>{r}</option>
            ))}
          </select>
        )}
        {!manual && !root && (
          <small>
            {roots.length ? tr('原目录已不可用，请重新选择。') : tr('请为这台设备配置项目根目录。')}
          </small>
        )}
        <label>{tr('可用 Agent')}</label>
        <div className="choices tool-agents">
          {available?.map((a) => (
            <button
              type="button"
              key={a}
              disabled={busy}
              className={'btn ' + (agent === a ? 'chosen' : '')}
              onClick={() => change(a)}
            >
              <Icon agent={a} />
              {isAcpPlugin(a) ? plugins[a]?.name + ' · ACP' : remoteAgents[a]}
            </button>
          ))}
        </div>
        {data.runtime && pluginDir && (
          <details className="acp-help">
            <summary>{tr('接入本机 ACP 插件')}</summary>
            <small>
              {tr('在运行工作台的设备上创建')} <code>{pluginDir}/my-agent.json</code>
              {tr('。将示例路径换成可信 CLI 的绝对路径，并按该 CLI 的要求修改 ACP 启动参数。')}
            </small>
            <pre>{pluginExample}</pre>
            <div className="between">
              <CopyButton text={pluginExample} label={tr('复制配置')} />
              <button
                type="button"
                className="btn"
                disabled={busy || !available}
                onClick={() => rescan((n) => n + 1)}
              >
                <RefreshCw size={14} />
                {tr('重新扫描')}
              </button>
            </div>
          </details>
        )}
        {issues.length > 0 && (
          <small role="alert">
            {tr('无法加载插件，请检查配置和文件权限 ·')} {issues.map((issue) => tr(issue)).join(tr('、'))}
          </small>
        )}
        {plugin && (
          <small>
            {plugin.profile === 'pi'
              ? tr(
                  'Pi · 每轮先校验审批扩展。写入、编辑和所有 Shell 命令需逐次确认，拒绝即停止本轮。读取免审批。',
                )
              : tr('本机 ACP 插件 · 仅转发插件主动发起的审批，无法保证拦截写入。请只使用可信插件。')}
          </small>
        )}
        {!agent && (
          <small>
            {error ||
              (available
                ? tr('未发现受支持的 Agent，请先在设备上安装对应 CLI。')
                : tr('正在检测设备上的 Agent…'))}
          </small>
        )}
        {canImport && (
          <div className="tabs">
            <button
              type="button"
              disabled={busy}
              className={!browsing ? 'active' : ''}
              onClick={() => showHistory(false)}
            >
              {tr('新建空白会话')}
            </button>
            <button
              type="button"
              disabled={busy}
              className={browsing ? 'active' : ''}
              onClick={() => showHistory(true)}
            >
              {tr('导入原生历史')}
            </button>
          </div>
        )}
        {browsing && agent ? (
          <Suspense fallback={<small>{tr('正在加载历史…')}</small>}>
            {importError && (
              <div className="error" role="alert">
                {importError}
              </div>
            )}
            <NativeHistory
              key={JSON.stringify([agent, root])}
              id={machine.id}
              directory={root}
              agent={agent}
              busy={busy}
              onImport={({ id: nativeId, modified }) =>
                void launch('importNative', {
                  id: machine.id,
                  directory: root,
                  agent,
                  nativeId,
                  modified: data.runtime ? modified : undefined,
                })
              }
            />
          </Suspense>
        ) : (
          <>
            <ModelPicker
              key={JSON.stringify([agent, root])}
              selected={model}
              catalog={catalog}
              locked={busy || !agent || (!root && !pending)}
              defaultLabel={
                data.runtime
                  ? tr('跟随本机 CLI')
                  : deferModels
                    ? tr('点击读取可用模型')
                    : tr('使用设备默认')
              }
              allowCustom
              onOpen={() => {
                if (deferModels && root) probeModels(root)
              }}
              select={(id) => {
                setModel(id)
                setEffort('')
              }}
            />
            {modelStatus && <small role="status">{modelStatus}</small>}
            {data.runtime && agent === 'claude' && (
              <>
                <CompactModelPicker
                  key={root}
                  selected={compactModel}
                  catalog={catalog}
                  locked={busy || (!root && !pending)}
                  select={setCompactModel}
                />
                <small>
                  {compactModel
                    ? tr(
                        '手动压缩会将上下文交给所选模型。与主模型不同时，自动压缩失败后可用它恢复一次，可能产生额外费用。',
                      )
                    : tr('本浏览器会记住当前项目的压缩模型，选择「跟随主模型」可取消单独指定。')}
                </small>
              </>
            )}
            {(!data.runtime || !!levels.length || !!selectedEffort) && (
              <label>
                {tr('思考强度')}
                <select
                  value={selectedEffort}
                  onChange={(e) => setEffort(e.target.value)}
                  disabled={busy || (!levels.length && !selectedEffort)}
                >
                  <option value="">{tr('默认')}</option>
                  {!levels.length && selectedEffort && (
                    <option value={selectedEffort}>
                      {tr(effortName(selectedEffort))} {tr('· 上次选择')}
                    </option>
                  )}
                  {levels.map((v) => (
                    <option key={v} value={v}>
                      {tr(effortName(v))} · {v}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {plugin ? (
              <small>{tr('插件需确认指定的模型才能接收消息。续接取决于插件是否支持恢复会话。')}</small>
            ) : data.runtime ? (
              <>
                <label>
                  {tr('权限模式')}
                  <select
                    disabled={busy}
                    value={permission}
                    onChange={(e) => setPermission(e.target.value)}
                  >
                    {Object.entries((agent && nativePermissions[agent]) || {}).map(([id, title]) => (
                      <option key={id} value={id}>
                        {tr(title)}
                      </option>
                    ))}
                  </select>
                </label>
                {!fullAccess && (
                  <small>{tr('下次在此项目使用同一 Agent 时，会预选上次的模型和权限。')}</small>
                )}
              </>
            ) : (
              <label className="check">
                <input type="checkbox" checked={worktree} onChange={(e) => fork(e.target.checked)} />{' '}
                {tr('在独立 Git worktree 中启动')}
              </label>
            )}
          </>
        )}
      </div>
      {!browsing && (
        <div className="launch-actions">
          {fullAccess && (
            <small id="launch-access">
              <strong>Full Access</strong>{' '}
              {tr('会跳过常规审批，可修改文件和执行命令。仅在可信项目中使用。')}
            </small>
          )}
          <button
            type="submit"
            className="btn primary"
            aria-describedby={fullAccess ? 'launch-access' : undefined}
            disabled={busy || !agent || (!root && !pending)}
          >
            {busy ? tr('正在处理…') : pending && history ? tr('添加目录并查看历史') : tr('启动会话')}
          </button>
        </div>
      )}
    </form>
  )
}

export function Settings({ s, busy, invoke, usage }: Controls & { s: RemoteSession; usage?(): void }) {
  const { data, remote } = useUI()
  const { catalog, status } = useSessionCatalog(s, true, remote.api, true)
  const [custom, setCustom] = useState(s.model)
  const [saved, mark] = useState('')
  const [confirm, setConfirm] = useState(false)
  useEffect(() => setCustom(s.model), [s.model])
  const choices = remoteEfforts(s.agent, catalog, s.model)
  const invalid = data.runtime && !!custom.trim() && !modelPattern.test(custom.trim())
  async function change(field: string, value: string) {
    mark('')
    if (await changeOption(invoke, field, value))
      mark(
        field === 'compactModel'
          ? tr('已保存本会话的压缩设置。')
          : data.runtime
            ? tr('已保存，下一轮生效。')
            : tr('已提交变更，以下显示设备返回的当前设置。'),
      )
  }
  const nativeActions = (
    <>
      {s.nativeId && !s.plugin && (
        <>
          <button className="btn" disabled={busy || s.thinking} onClick={() => invoke('syncNative')}>
            <RefreshCw size={15} /> {tr('同步原生记录')}
          </button>
          <small>{tr('仅追加原生会话的新正文。历史有分歧时保留双方记录。')}</small>
        </>
      )}
      <button
        className="btn"
        disabled={busy || s.thinking}
        onClick={() => invoke('action', { action: s.active ? 'archive' : 'resume' })}
      >
        {s.active ? tr('归档会话') : tr('恢复会话')}
      </button>
      <small>{tr('归档保留本机记录和原生会话。恢复后，下一条消息会沿用同一线程。')}</small>
    </>
  )
  const modes = (data.runtime ? nativePermissions : permissions)[s.agent]
  const locked = busy || !s.active || s.local || !!(data.runtime && s.thinking)
  return (
    <div className="tool-view">
      <div className="stack">
        <div className="between">
          <h3>{data.runtime ? tr('本机直连 · ') + agentName(s) : tr('当前会话')}</h3>
          {usage && (
            <button className="btn" onClick={usage}>
              <Clock />
              {tr('用量统计')}
            </button>
          )}
        </div>
        {s.nativeId && (
          <small style={{ overflowWrap: 'anywhere' }}>
            {tr('原生会话 ID ·')} {s.nativeId}
          </small>
        )}
        {!s.active || s.local ? (
          <small>{tr('恢复或切换至远程控制后可修改参数。')}</small>
        ) : data.runtime && s.thinking ? (
          <small>{tr('当前任务结束后可修改会话设置。')}</small>
        ) : (
          saved && <small>{saved}</small>
        )}
        <ModelPicker
          defaultLabel={tr('设备默认')}
          selected={s.model}
          catalog={catalog}
          locked={locked || s.agent === 'dsh'}
          select={(id) => void change('model', id)}
        />
        {data.runtime && <small>{tr('只更改当前会话。使用默认模型时由本机 CLI 选择。')}</small>}
        {status && <small role="status">{status}</small>}
        <form
          className="between"
          onSubmit={(e) => {
            e.preventDefault()
            void change('model', custom.trim())
          }}
        >
          <input
            aria-label={tr('自定义模型 ID')}
            disabled={locked || s.agent === 'dsh'}
            aria-invalid={!!invalid}
            placeholder={tr('自定义模型 ID')}
            value={custom}
            onChange={(e) => setCustom(e.target.value)}
          />
          <button
            className="btn"
            disabled={locked || invalid || custom.trim() === s.model || s.agent === 'dsh'}
          >
            {tr('应用模型')}
          </button>
        </form>
        {invalid && <small role="alert">{tr('请填写有效的模型 ID，例如 provider/model。')}</small>}
        {data.runtime && s.agent === 'claude' && (
          <div className="compact-settings">
            <CompactModelPicker
              selected={s.compactModel || ''}
              catalog={catalog}
              locked={locked}
              select={(id) => void change('compactModel', id)}
              action={
                <button
                  className="link"
                  disabled={locked || !s.nativeId || !!s.queuedCount}
                  onClick={() =>
                    invoke('send', {
                      text: '/compact',
                      expectedCompactModel: s.compactModel || s.model,
                      fullAccess: s.permission === 'full-access' ? true : undefined,
                    })
                  }
                >
                  {tr('立即压缩')}
                </button>
              }
            />
            <small>
              {s.queuedCount ? tr('请先处理队列。') : !s.nativeId ? tr('首次对话后可压缩。') : ''}
              {tr(
                '手动压缩会将上下文交给所选模型。选择与主模型不同的模型后，网页和本人飞书话题的原生自动压缩失败时（含内容拒绝），会用它恢复一次，成功后由主模型续接。可能产生额外费用。选「跟随主模型」可关闭恢复。',
              )}
            </small>
          </div>
        )}
        {(choices.length > 0 || s.effort) && (
          <label>
            {tr('思考强度')}
            <select disabled={locked} value={s.effort} onChange={(e) => change('effort', e.target.value)}>
              <option value="">{tr('默认')}</option>
              {[...new Set([...choices, s.effort])].filter(Boolean).map((v) => (
                <option key={v} value={v}>
                  {tr(effortName(v))} · {v}
                </option>
              ))}
            </select>
          </label>
        )}
        {data.runtime && s.runningPermission && (
          <small>
            {tr('本轮实际权限 ·')} {tr(runtimePermissionLabel(s))}
          </small>
        )}
        {modes && (
          <label>
            {data.runtime && s.runningPermission ? tr('下轮权限模式') : tr('权限模式')}
            <select
              disabled={locked}
              value={s.permission}
              onChange={(e) => change('permission', e.target.value)}
            >
              {!Object.hasOwn(modes, s.permission) && (
                <option value={s.permission} disabled>
                  {s.permission || tr('未指定')}
                </option>
              )}
              {Object.entries(modes).map(([k, v]) => (
                <option key={k} value={k} disabled={k === 'full-access' && !!s.queuedCount}>
                  {tr(v)}
                </option>
              ))}
            </select>
          </label>
        )}
        {data.runtime && !s.plugin && !!s.queuedCount && (
          <small>{tr('排队消息按执行时的设置处理。队列清空后可开启 Full Access。')}</small>
        )}
        {data.runtime && s.permission === 'full-access' && (
          <small className="access-warning">
            {s.feishuAccess?.full
              ? tr('当前网页会话和本人飞书话题均已开启 Full Access。可在「同步会话」撤销飞书授权。')
              : tr('网页已开启 Full Access。本人飞书话题仍使用默认审批，可在「同步会话」单独授权。')}
          </small>
        )}
        {!data.runtime && s.agent === 'codex' && (
          <div className="between">
            <label>
              {tr('协作模式')}
              <select
                disabled={locked}
                value={s.collaboration}
                onChange={(e) => change('plan', e.target.value)}
              >
                <option value="default">{tr('默认')}</option>
                <option value="plan">{tr('计划')}</option>
              </select>
            </label>
            <label>
              {tr('服务等级')}
              <select disabled={locked} value={s.tier} onChange={(e) => change('tier', e.target.value)}>
                <option value="standard">{tr('标准')}</option>
                <option value="fast">{tr('快速')}</option>
              </select>
            </label>
          </div>
        )}
        {data.runtime ? (
          nativeActions
        ) : (
          <>
            <div className="tool-actions">
              {['codex', 'claude'].includes(s.agent) && (
                <button
                  className="btn"
                  disabled={busy}
                  onClick={() => invoke('action', { action: 'fork' })}
                >
                  <GitFork />
                  {tr('从最近完成的轮次分叉')}
                </button>
              )}
              {s.active ? (
                <button className="btn" disabled={busy} onClick={() => setConfirm(!confirm)}>
                  {tr('归档会话')}
                </button>
              ) : (
                <button
                  className="btn"
                  disabled={busy}
                  onClick={() => invoke('action', { action: 'resume' })}
                >
                  {tr('恢复会话')}
                </button>
              )}
            </div>
            {confirm && s.active && (
              <div className="group">
                {tr('归档会结束当前 Agent 进程。')}
                {s.agent === 'codex' && tr('Codex 线程可能同时从原生历史列表移出，可在「归档」中恢复。')}
                <button
                  className="btn"
                  disabled={busy}
                  onClick={() => invoke('action', { action: 'archive' })}
                >
                  {tr('确认归档')}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}

export function Sync({ s, invoke, busy }: Controls & { s: RemoteSession }) {
  const { data, copy, go, act } = useUI()
  if (data.runtime) return <TopicSync s={s} invoke={invoke} busy={busy} />
  const cmd = '!bridge ' + s.id
  const admin = data.me.role === 'admin'
  return (
    <div className="tool-view">
      <div className="stack">
        <p>
          {tr('用已绑定的账号私聊机器人，发送下方指令。')}
          {admin
            ? tr('后续对话会双向同步，群聊无法绑定开发会话。')
            : tr('飞书只读同步，发起任务请使用网页工作台。')}
        </p>
        <button className="tool-copy" onClick={() => copy(cmd)}>
          <code>{cmd}</code>
          <Copy size={16} />
        </button>
        {platforms.map((p) => (
          <div key={p} className="between">
            <Brand p={p} />
            <b className="grow">{tr(platformNames[p])}</b>
            {s.links.includes(p) ? (
              <button className="btn" onClick={() => invoke('unlink', { platform: p })}>
                {tr('取消同步')}
              </button>
            ) : data.demo ? (
              <button
                className="btn"
                onClick={async () => {
                  await act('simulate', { platform: p, text: cmd })
                  await invoke('refresh')
                }}
              >
                {tr('模拟关联')}
              </button>
            ) : (
              <small>
                {!data.me.ids[p]
                  ? tr('未绑定账号')
                  : data.platforms[p] === 'online'
                    ? tr('等待私聊关联')
                    : tr('平台离线')}
              </small>
            )}
          </div>
        ))}
        <button className="btn" onClick={() => go('channels')}>
          <Link2 />
          {tr('平台接入')}
          {data.demo ? tr('与模拟私聊') : ''}
        </button>
        <div className="group">
          <b>{tr('私聊指令')}</b>
          <code>{admin ? '!settings · !model · !effort · !plan' : '!settings · !models'}</code>
          <code>{admin ? '!history · !steer · !stop · !resume · !leave' : '!history · !leave'}</code>
        </div>
      </div>
    </div>
  )
}
type View = {
  kind: 'directory' | 'file' | 'git' | 'diff'
  path: string
  staged?: boolean
  repository?: string
}
export function Files({
  id,
  git,
  path,
  staged,
  repository,
  reference,
  preview,
}: {
  id: string
  git: boolean
  path?: string
  staged?: boolean
  repository?: string
  reference?: (path: string) => void
  preview?: (link: FileLink) => void
}) {
  const [view, show] = useState<View>(
    path ? { kind: 'diff', path, staged, repository } : { kind: git ? 'git' : 'directory', path: '.' },
  )
  const [files, load] = useState<RemoteFiles>()
  const [changedOnly, filterChanged] = useState(false)
  const [query, search] = useState('')
  const changes = new Map<string, NonNullable<RemoteFiles['diffs']>>()
  for (const d of files?.diffs ?? []) {
    const name = d.repository ?? '.'
    if (!changes.has(name)) changes.set(name, [])
    changes.get(name)!.push(d)
  }
  const repos = files?.repositories
    ?.filter(
      (r) =>
        (!changedOnly || r.changes > 0 || r.unavailable) &&
        r.name.toLowerCase().includes(query.trim().toLowerCase()),
    )
    .sort((a, b) => Number(!!b.changes) - Number(!!a.changes))
  const { remote, data, open } = useUI()
  const directory = data.runtime && remote.index?.sessions.find((s) => s.id === id)?.directory
  const [error, fail] = useState('')
  useEffect(() => {
    let alive = true
    load(undefined)
    fail('')
    const ctrl = new AbortController()
    remote.api
      .request<RemoteFiles>('files', { id, ...view }, ctrl.signal)
      .then((r) => {
        if (alive) load(r)
      })
      .catch((e) => {
        if (alive) fail(message(e))
      })
    return () => {
      alive = false
      ctrl.abort()
    }
  }, [view, id, remote.api])
  function diffRow(d: NonNullable<RemoteFiles['diffs']>[number]) {
    return (
      <button
        className="tool-file"
        key={d.path + String(d.staged)}
        onClick={() => show({ kind: 'diff', path: d.path, staged: d.staged, repository: d.repository })}
      >
        <span className="grow">{d.path}</span>
        <small>{d.staged ? tr('已暂存') : tr('未暂存')}</small>
        <em>+{d.added}</em>
        <strong>−{d.removed}</strong>
      </button>
    )
  }
  return (
    <div className="tool-view">
      <div className="stack">
        <div className="between">
          {view.path !== '.' && (
            <button
              className="icon"
              title={tr('返回上一级')}
              onClick={() =>
                show({
                  kind: git ? 'git' : 'directory',
                  path: git ? '.' : view.path.split('/').slice(0, -1).join('/') || '.',
                })
              }
            >
              <ArrowLeft size={17} />
            </button>
          )}
          <b className="grow">
            {git ? <GitBranch size={16} /> : <Folder size={16} />}{' '}
            {view.path === '.'
              ? git
                ? tr('Git 工作区')
                : tr('项目根目录')
              : (view.repository ? view.repository + '/' : '') + view.path}
          </b>
          <button className="icon" title={tr('刷新文件')} onClick={() => show({ ...view })}>
            <RefreshCw size={16} />
          </button>
        </div>
        {!files &&
          (error ? (
            <PageState
              kind="error"
              title={tr('暂时无法读取')}
              detail={error}
              action={() => show({ ...view })}
            />
          ) : (
            <PageState title={tr('正在读取…')} />
          ))}
        {data.runtime && view.kind === 'git' && files && (
          <>
            <small>
              {files.text?.replace(/^# branch\.head /, '')} {tr('· 仅显示已跟踪文件的差异')}
            </small>
            {repos && files.repositories?.length ? (
              <>
                <div className="repo-filters">
                  <input
                    type="search"
                    aria-label={tr('筛选仓库')}
                    placeholder={tr('筛选仓库')}
                    value={query}
                    onChange={(e) => search(e.target.value)}
                  />
                  <label>
                    <input
                      type="checkbox"
                      checked={changedOnly}
                      onChange={(e) => filterChanged(e.target.checked)}
                    />
                    {tr('仅看变更')}
                  </label>
                </div>
                {!repos.length && <PageState kind="empty" title={tr('没有匹配的仓库')} />}
                {repos.map((r) => (
                  <details className="repo-changes" key={r.name} open={!!r.changes}>
                    <summary>
                      <b>{r.name === '.' ? tr('项目根目录') : r.name}</b>
                      <small>{r.unavailable ? tr('暂时无法读取') : r.branch}</small>
                      {!r.unavailable && <em>{r.changes}</em>}
                    </summary>
                    {r.unavailable ? (
                      <small>{tr('请检查仓库和读取权限后刷新')}</small>
                    ) : r.changes ? (
                      changes.get(r.name)?.map(diffRow)
                    ) : (
                      <small>{tr('暂无已跟踪的文件变更')}</small>
                    )}
                  </details>
                ))}
              </>
            ) : repos ? (
              <PageState kind="empty" title={tr('当前目录和一级子目录中没有 Git 仓库')} />
            ) : null}
            {!repos && files.diffs?.length === 0 && <PageState kind="empty" title={tr('暂无变更')} />}
          </>
        )}
        {files?.entries?.length === 0 && <PageState kind="empty" title={tr('空目录')} />}
        {files?.entries?.map((f) => (
          <button
            className="tool-file"
            key={f.name}
            onClick={() => {
              const path = (view.path === '.' ? '' : view.path + '/') + f.name
              if (
                f.type !== 'directory' &&
                preview &&
                data.runtime &&
                (prototypeFile(path) || projectImage(path))
              )
                return preview({ id, path })
              show({ kind: f.type === 'directory' ? 'directory' : 'file', path })
            }}
          >
            {f.type === 'directory' ? <Folder size={17} /> : <FileCode2 size={17} />}
            <span className="grow">{f.name}</span>
            <ChevronRight size={15} />
          </button>
        ))}
        {!repos && files?.diffs?.map(diffRow)}
        {files?.text !== undefined && view.path !== '.' && (
          <>
            {view.kind === 'diff' && (
              <small>
                {view.staged ? tr('已暂存 · 提交与暂存区的差异') : tr('未暂存 · 暂存区与工作区的差异')}
              </small>
            )}
            <div className="code-tools">
              {preview && view.kind === 'file' && (
                <button className="btn reference-file" onClick={() => preview({ id, path: view.path })}>
                  {tr('预览文件')}
                </button>
              )}
              {reference && (
                <button className="btn reference-file" onClick={() => reference(view.path)}>
                  {tr('引用路径到对话')}
                </button>
              )}
              {directory && (
                <button
                  className="btn reference-file"
                  onClick={() => open({ type: 'analyze', directory, path: view.path })}
                >
                  {tr('请个人助手分析')}
                </button>
              )}
            </div>
          </>
        )}
        {files?.text !== undefined && !(data.runtime && view.kind === 'git') && (
          <pre className="tool-code">
            {view.kind === 'diff'
              ? files.text.split('\n').map((line, i) => (
                  <div
                    key={i}
                    className={line.startsWith('+') ? 'plus' : line.startsWith('-') ? 'minus' : ''}
                  >
                    {line + '\n'}
                  </div>
                ))
              : files.text || tr('暂无内容')}
          </pre>
        )}
      </div>
    </div>
  )
}
