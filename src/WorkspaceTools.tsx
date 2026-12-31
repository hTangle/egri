import { tr } from './i18n.ts'
import { lazy, Suspense, useEffect, useState, useRef } from 'react'
import { Extensions } from './Extensions.tsx'
import { timeoutDefaults } from '../timeouts.ts'
import { validAttachment } from '../shared.ts'
import { FilePlus2 } from 'lucide-react'
import type { RemoteSession } from '../shared.ts'
import { useUI } from './ui.tsx'
import { nativeRequest, errorMessage } from './remote.ts'
import type { Controls } from './RemoteTools.tsx'
import './workspace-tools.css'

type HistoryView = {
  common?: number
  local?: number
  native?: number
  points: { seq: number; point?: string; label: string }[]
}
type Repo = { branch: string; revision: string; branches: string[]; dirty: boolean; trees: string[] }
type Cap = { version?: string; rows: Record<string, string> }
const InteractiveTerminal = lazy(() => import('./InteractiveTerminal.tsx'))
const tabs = ['对话历史', 'Git 工作树', '只读终端', 'Agent 能力', '交互终端'] as const
export function WorkspaceTools({
  s,
  invoke,
  busy,
  insert,
}: { s: RemoteSession; insert: (text: string) => void } & Controls) {
  const [tab, select] = useState<(typeof tabs)[number]>(tabs[0])
  const [notice, say] = useState('')
  const [working, work] = useState(false)
  const [history, historyView] = useState<HistoryView>()
  const [repo, git] = useState<Repo>()
  const [cap, capabilities] = useState<Cap>()
  const [line, command] = useState('git status')
  const { data } = useUI()
  const [authorized, allow] = useState<{ ticket: string; minutes: number }>()
  const minutes = authorized?.minutes ?? (data.timeouts ?? timeoutDefaults).readGrantMinutes
  useEffect(() => {
    if (!authorized) return
    const timer = setTimeout(() => allow(undefined), authorized.minutes * 60000)
    return () => {
      clearTimeout(timer)
      void nativeRequest('consoleClose', { id: s.id, ticket: authorized.ticket }).catch(() => {})
    }
  }, [authorized, s.id])
  const [output, print] = useState('')
  const id = s.id
  const blocked = !s.active || s.thinking || !!s.queuedCount || ['plan', 'read-only'].includes(s.permission)
  const pending = busy || working
  async function perform(f: () => Promise<void>) {
    if (pending) return
    work(true)
    say('')
    try {
      await f()
    } catch (e) {
      say(errorMessage(e))
    } finally {
      work(false)
    }
  }
  function load(next: typeof tab, native = false) {
    select(next)
    allow(undefined)
    print('')
    void perform(async () => {
      if (next === tabs[0]) {
        historyView(undefined)
        historyView(await nativeRequest<HistoryView>('historyPoints', { id, native }))
      }
      if (next === tabs[1]) {
        git(undefined)
        git(await nativeRequest<Repo>('branches', { id }))
      }
      if (next === tabs[3]) capabilities(await nativeRequest<Cap>('capabilities', { id }))
    })
  }
  useEffect(() => {
    load(tabs[0])
  }, [id])
  function change(op: string, description: string, value = '') {
    if (!repo || !window.confirm(description + tr('？') + '\n' + s.directory)) return
    void perform(async () => {
      const r = await nativeRequest<{ directory?: string }>(op, {
        id,
        value,
        revision: repo.revision,
        confirm: true,
      })
      say(r.directory ? tr('独立工作树已创建，新建会话时可输入下方目录。') : tr('已更新工作区'))
      git(await nativeRequest<Repo>('branches', { id }))
    })
  }
  return (
    <div className="ws-tools">
      <nav>
        {tabs.map((t) => (
          <button
            className="btn"
            aria-pressed={tab === t}
            key={t}
            disabled={pending}
            onClick={() => load(t)}
          >
            {tr(t)}
          </button>
        ))}
      </nav>
      {notice && <p role="alert">{notice}</p>}
      {working && <small role="status">{tr('正在核对…')}</small>}
      {tab === tabs[0] && (
        <>
          <small>
            {tr('回到某一轮会创建独立对话，保留原会话和当前文件。摘要是可编辑草稿，不包含完整原生上下文。')}
          </small>
          {s.nativeId && !s.plugin && (
            <button className="btn" disabled={pending || s.thinking} onClick={() => load(tab, true)}>
              {tr('核对原生历史')}
            </button>
          )}
          {history?.common !== undefined && (
            <p>
              {tr('共同完成')} {history.common} {tr('轮 · 此后工作台')} {history.local} {tr('条，CLI')}{' '}
              {history.native} {tr('条。仅共同轮次且原生协议支持时可分叉。')}
              {s.agent === 'opencode' &&
                tr('OpenCode 使用下一轮消息作为分界点。没有可核对的分界点时可选摘要续接。')}
            </p>
          )}
          {history && !history.points.length && <small>{tr('暂无可回退的完整轮次')}</small>}
          {history?.points
            .slice()
            .reverse()
            .map((p, i) => (
              <section key={p.seq}>
                <span>
                  {tr('第')} {history.points.length - i} {tr('轮 ·')} {p.label}
                </span>
                <button
                  className="btn"
                  disabled={pending || s.thinking}
                  onClick={() => invoke('handoff', { through: p.seq })}
                >
                  {tr('摘要续接')}
                </button>
                {p.point && (
                  <button
                    className="btn"
                    disabled={pending || s.thinking}
                    onClick={() => invoke('forkAt', { seq: p.seq, point: p.point })}
                  >
                    {tr('从此分叉')}
                  </button>
                )}
              </section>
            ))}
          {s.archived && (
            <button
              className="btn"
              disabled={pending}
              onClick={() =>
                window.confirm(
                  tr('永久移除该会话在工作台的消息、图片和文件快照？原生历史、审计与用量记录保留。'),
                ) && invoke('removeRecord')
              }
            >
              {tr('移除工作台记录')}
            </button>
          )}
        </>
      )}
      {tab === tabs[1] && repo && (
        <>
          <p>
            {repo.branch} · {repo.revision.slice(0, 10)} ·{' '}
            {repo.dirty ? tr('有未提交的改动') : tr('工作区干净')}
          </p>
          <small>{tr('切换分支影响同一目录的所有会话。独立工作树基于当前提交，不带未提交的改动。')}</small>
          {blocked && <small>{tr('仅空闲且有写权限的活动会话可操作')}</small>}
          <button
            className="btn"
            disabled={blocked || pending}
            onClick={() => change('addTree', tr('创建独立工作树'))}
          >
            {tr('创建独立工作树')}
          </button>
          {repo.trees.map((path) => (
            <section key={path}>
              <code>{path}</code>
              <button
                className="btn"
                disabled={blocked || pending}
                onClick={() => change('removeTree', tr('移除未改动的工作树 ') + path, path)}
              >
                {tr('移除')}
              </button>
            </section>
          ))}
          {repo.branches.map((b) => (
            <section key={b}>
              <span>{b}</span>
              {b === repo.branch ? (
                <small>{tr('当前')}</small>
              ) : (
                <button
                  className="btn"
                  disabled={blocked || repo.dirty || pending}
                  onClick={() => change('switchBranch', tr('切换到 ') + b, b)}
                >
                  {tr('切换')}
                </button>
              )}
            </section>
          ))}
        </>
      )}
      {tab === tabs[2] && (
        <>
          <code>{s.directory}</code>
          <small>
            {tr(
              '单次只读命令 · pwd、ls、cat、git status、git log、git diff（统计）。不运行 Shell 脚本，有效期',
            )}{' '}
            {minutes} {tr('分钟，切换面板或关闭后撤销。')}
          </small>
          {!authorized ? (
            <button
              className="btn"
              disabled={!s.active || pending}
              onClick={() =>
                perform(async () =>
                  allow(
                    await nativeRequest<{ ticket: string; minutes: number }>('consoleGrant', {
                      id,
                      confirm: true,
                    }),
                  ),
                )
              }
            >
              {tr('授权本次只读终端')}
            </button>
          ) : (
            <>
              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  void perform(async () => {
                    print('')
                    const r = await nativeRequest<{ text: string }>('consoleRead', {
                      id,
                      line,
                      ticket: authorized.ticket,
                    })
                    print('$ ' + line + '\n' + (r.text || tr('（无输出）')))
                  })
                }}
              >
                <input aria-label={tr('只读命令')} value={line} onChange={(e) => command(e.target.value)} />
                <button className="btn" disabled={pending}>
                  {tr('执行')}
                </button>
              </form>
              <pre>{output}</pre>
            </>
          )}
        </>
      )}
      {tab === tabs[4] && (
        <Suspense fallback={<small>{tr('正在加载终端…')}</small>}>
          <InteractiveTerminal id={id} blocked={blocked || pending} />
        </Suspense>
      )}
      {tab === tabs[3] && !s.plugin && <Extensions s={s} insert={insert} />}
      {tab === tabs[3] && cap && (
        <>
          <strong>
            {s.plugin ? s.plugin.name + tr(' · ACP 适配器') : s.agent} · {cap.version || tr('版本未知')}
          </strong>
          <small>
            {s.plugin
              ? tr('能力来自本会话的协议声明和实际回执。仅安装信任的本机插件。')
              : tr('来自当前设备的 CLI 帮助、工作台适配和运行中协议声明。模型支持范围以实际请求为准。')}
          </small>
          {Object.entries(cap.rows).map(([k, v]) => (
            <section key={k}>
              <span>{tr(k)}</span>
              {v
                .split(' / ')
                .map((value) => tr(value))
                .join(' / ')}
            </section>
          ))}
        </>
      )}
    </div>
  )
}

// Small text can be edited inline. Other files stay in this composer until send.
export function TextAttachment({
  insert,
  file,
  disabled,
}: {
  file: (f: File) => void
  insert: (text: string) => void
  disabled: boolean
}) {
  const ref = useRef<HTMLInputElement>(null)
  const { notify } = useUI()
  async function attach(input: HTMLInputElement) {
    const f = input.files?.[0]
    input.value = ''
    if (!f) return
    if (validAttachment(f.name) && (f.size > 32768 || /\.(pdf|docx|xlsx|pptx|zip|tsv)$/i.test(f.name)))
      return file(f)
    if (
      !/^[^./\\\x00-\x1f][^/\\\x00-\x1f]*\.(txt|md|csv|ts|tsx|js|jsx|py|go|rs|java|css|log|json|yaml|yml|xml|sql|toml)$/i.test(
        f.name,
      ) ||
      f.size > 32768 ||
      /secret|credential|auth\.json/i.test(f.name)
    )
      return notify(tr('请选择文本、代码、PDF、Office 文档或 ZIP，避免凭据文件'))
    try {
      const text = new TextDecoder('utf8', { fatal: true }).decode(await f.arrayBuffer())
      if (
        !text.trim() ||
        text.includes('\0') ||
        /-----BEGIN [\w ]*PRIVATE KEY-----|(?:api[_-]?key|password|secret|token|authorization)["']?\s*[:=]/i.test(
          text,
        )
      )
        return notify(tr('文件为空、非文本或可能含凭据，未加入草稿'))
      if (
        ref.current === input &&
        !input.disabled &&
        window.confirm(
          tr('将 ') + f.name + tr(' 的全文加入当前草稿？发送时将交给模型并按会话设置同步，请先核对内容。'),
        )
      )
        insert(tr('\n\n附件 ') + f.name + '\n' + text + '\n')
    } catch {
      notify(tr('读取失败，请使用 UTF-8 文本'))
    }
  }
  return (
    <>
      <input
        hidden
        disabled={disabled}
        ref={ref}
        type="file"
        aria-label={tr('选择文本附件或文档')}
        onChange={(e) => void attach(e.currentTarget)}
      />
      <button
        type="button"
        className="text-attach"
        title={tr('添加文件 · 小文本可编辑，文档及压缩包仅本轮可用')}
        disabled={disabled}
        onClick={() => ref.current?.click()}
      >
        <FilePlus2 size={16} />
      </button>
    </>
  )
}
