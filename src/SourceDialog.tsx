import { tr } from './i18n.ts'
import { useState, useEffect, useMemo, useRef } from 'react'
import { Eye, FolderPlus, GitCommitHorizontal, RefreshCw, Search } from 'lucide-react'
import { codeLimits } from '../shared.ts'
import type { CodeCatalog, Session } from '../shared.ts'
import { Dialog, useUI } from './ui.tsx'
import { projectName } from './sessions.ts'
import { errorMessage } from './remote.ts'
import { requestCode } from './ProjectSources.tsx'

type Target = { id: string } | { bot: string }

function Preview({
  target,
  directory,
  commit,
  path,
}: {
  target: Target
  directory: string
  commit: string
  path: string
}) {
  const [text, show] = useState<string>()
  const [error, fail] = useState('')
  useEffect(() => {
    const ctrl = new AbortController()
    void requestCode<{ text: string }>(
      { ...target, action: 'preview', directory, commit, path },
      ctrl.signal,
    )
      .then((r) => {
        if (!ctrl.signal.aborted) show(r.text)
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) fail(errorMessage(e))
      })
    return () => ctrl.abort()
  }, [target, directory, commit, path])
  return text !== undefined ? (
    <pre className="code-preview">{text || tr('没有正文')}</pre>
  ) : (
    <small role="status">{error || tr('正在读取提交内容…')}</small>
  )
}

type Props =
  { session: Session; file?: never } | { session?: never; file: { path: string; directory: string } }
export default function SourceDialog({ session: s, file }: Props) {
  const { remote, data, select, go, notify } = useUI()
  const bots = data.bots.filter((b) => b.backend === 'personal' && b.enabled)
  const [bot, pickBot] = useState(bots[0]?.id || '')
  const id = s?.id
  const target = useMemo<Target>(() => (id ? { id } : { bot }), [id, bot])
  const active = useRef(true)
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  const machine = remote.index?.machines.find((m) => m.id === 'local')
  const [chosen, choose] = useState(file?.directory || s?.code?.directory || '')
  const directory = chosen || machine?.roots[0] || ''
  const [catalog, setCatalog] = useState<CodeCatalog>()
  const [error, fail] = useState('')
  const [busy, lock] = useState(false)
  const [preview, inspect] = useState('')
  const [filter, search] = useState('')
  const [limit, more] = useState(80)
  const [revision, refresh] = useState(0)
  const [selected, pick] = useState<string[]>([])
  const [version] = useState(s?.codeVersion ?? '')
  const [original] = useState(s?.code)
  const conflict = version !== (s?.codeVersion ?? '')
  const [reset, confirm] = useState(false)
  useEffect(() => {
    const ctrl = new AbortController()
    setCatalog(undefined)
    inspect('')
    pick([])
    search('')
    more(80)
    fail('')
    if (directory && (id || bot))
      void requestCode<CodeCatalog>({ ...target, action: 'catalog', directory }, ctrl.signal)
        .then((result) => {
          if (ctrl.signal.aborted) return
          setCatalog(result)
          if (original?.directory === directory && original.commit === result.commit) pick(original.paths)
          if (file?.directory === directory && revision === 0) {
            if (result.entries.some((f) => f.path === file.path)) {
              search(file.path)
              inspect(file.path)
              pick([file.path])
            } else fail(tr('这个文件未提交或不在可选范围内。可手动改选其他文件。'))
          }
        })
        .catch((e) => {
          if (!ctrl.signal.aborted) fail(errorMessage(e))
        })
    return () => ctrl.abort()
  }, [directory, target, revision, original, file, id, bot])
  const candidates =
    catalog?.entries.filter((f) => f.path.toLowerCase().includes(filter.trim().toLowerCase())) ?? []
  const bytes = catalog?.entries.reduce((n, f) => n + (selected.includes(f.path) ? f.bytes : 0), 0) ?? 0
  const running = s?.status === 'running' || s?.status === 'waiting'
  const unchanged =
    original &&
    original.commit === catalog?.commit &&
    original.directory === directory &&
    original.paths.length === selected.length &&
    original.paths.every((p) => selected.includes(p))
  async function add() {
    lock(true)
    try {
      const result = await remote.api.request<{ directory?: string }>('chooseProject')
      if (result.directory) {
        choose(result.directory)
        remote.refresh()
      }
    } catch (e) {
      fail(errorMessage(e))
    } finally {
      lock(false)
    }
  }
  async function save(remove = false) {
    lock(true)
    try {
      const selection = { directory, commit: catalog?.commit, paths: selected }
      const result = await requestCode<{ id?: string }>(
        s
          ? { id: s.id, version, ...(remove ? { action: 'remove' } : { action: 'assign', ...selection }) }
          : { action: 'start', bot, ...selection },
      )
      const sid = id || result.id
      if (active.current && sid) {
        select(sid)
        notify(remove ? tr('已撤销项目授权') : tr('已固定本会话的代码版本'))
      }
    } catch (e) {
      fail(errorMessage(e))
    } finally {
      lock(false)
    }
  }
  if (file && !bots.length)
    return (
      <Dialog title={tr('请个人助手分析')}>
        <div className="body stack">
          <p>{tr('请先在智能体中创建或启用本机 Claude 个人助手。团队智能体无权访问开发项目。')}</p>
          <button className="btn primary" onClick={() => go('bots')}>
            {tr('管理智能体')}
          </button>
        </div>
      </Dialog>
    )
  const roots = Array.from(new Set([...(machine?.roots ?? []), ...(chosen ? [chosen] : [])]))
  return (
    <Dialog title={tr('项目代码资料')}>
      <div className="body stack code-dialog">
        {conflict ? (
          <p role="alert">{tr('其他窗口已更新授权，请重新打开此面板。')}</p>
        ) : (
          <>
            {file && (
              <label>
                {tr('个人助手')}
                <select value={bot} disabled={busy} onChange={(e) => pickBot(e.target.value)}>
                  {bots.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </select>
                <small>{tr('只使用已提交版本，工作区改动和开发会话不会带入。确认后创建新对话。')}</small>
              </label>
            )}
            <div className="between">
              <label htmlFor="code-project">{tr('本机 Git 项目')}</label>
              {machine?.canPickProject && (
                <button className="link" disabled={busy} onClick={add}>
                  <FolderPlus size={15} />
                  {tr('添加本机目录')}
                </button>
              )}
            </div>
            <select
              id="code-project"
              disabled={busy}
              value={directory}
              onChange={(e) => choose(e.target.value)}
            >
              {roots.map((r) => (
                <option value={r} key={r}>
                  {projectName(r)} · {r}
                </option>
              ))}
            </select>
            <div className="between code-version">
              <span>
                <GitCommitHorizontal size={16} />{' '}
                {catalog
                  ? tr('当前提交 ') + catalog.commit.slice(0, 8)
                  : !directory
                    ? tr('请添加本机 Git 项目')
                    : error
                      ? tr('无法读取提交')
                      : tr('正在读取清单…')}
              </span>
              <button
                className="icon"
                title={tr('刷新清单')}
                disabled={busy}
                onClick={() => refresh((v) => v + 1)}
              >
                <RefreshCw size={15} />
              </button>
            </div>
            {error && (
              <p role="alert" className="error">
                {error}
              </p>
            )}
            {original && (
              <div className="code-current">
                <details>
                  <summary>
                    {tr('已授权')} {projectName(original.directory)} · {original.commit.slice(0, 8)} ·{' '}
                    {original.paths.length} {tr('个文件')}
                  </summary>
                  {original.paths.map((p) => (
                    <code key={p}>{p}</code>
                  ))}
                </details>
                {original.commit !== catalog?.commit && catalog && (
                  <small>{tr('对话仍使用原版本。要改用当前提交，请重新勾选并确认。')}</small>
                )}
              </div>
            )}
            {catalog && (
              <>
                <label className="code-search">
                  <Search size={16} />
                  <input
                    type="search"
                    aria-label={tr('筛选代码文件')}
                    placeholder={tr('按文件名或路径筛选')}
                    value={filter}
                    onChange={(e) => {
                      search(e.target.value)
                      more(80)
                    }}
                  />
                </label>
                <div className="code-paths">
                  {candidates.slice(0, limit).map((f) => (
                    <div key={f.path}>
                      <div className="code-column">
                        <label className="check">
                          <input
                            type="checkbox"
                            checked={selected.includes(f.path)}
                            disabled={
                              busy ||
                              (!selected.includes(f.path) &&
                                (selected.length >= codeLimits.files || bytes + f.bytes > codeLimits.bytes))
                            }
                            onChange={(e) =>
                              pick(
                                e.target.checked
                                  ? [...selected, f.path]
                                  : selected.filter((p) => p !== f.path),
                              )
                            }
                          />
                          <span>{f.path}</span>
                          <small>{Math.ceil(f.bytes / 1024)} KiB</small>
                        </label>
                        <button
                          type="button"
                          className="icon"
                          title={tr('预览 ') + f.path}
                          aria-expanded={preview === f.path}
                          onClick={() => inspect(preview === f.path ? '' : f.path)}
                        >
                          <Eye size={16} />
                        </button>
                      </div>
                      {preview === f.path && (
                        <Preview
                          key={catalog.commit + f.path}
                          target={target}
                          directory={directory}
                          path={f.path}
                          commit={catalog.commit}
                        />
                      )}
                    </div>
                  ))}
                  {!candidates.length && (
                    <small>
                      {catalog.entries.length
                        ? tr('没有匹配的文件')
                        : tr('没有可选的已提交源码或文档。每个文件最多 128 KiB。')}
                    </small>
                  )}
                  {candidates.length > limit && (
                    <button className="link" onClick={() => more(limit + 80)}>
                      {tr('继续显示 · 剩余')} {candidates.length - limit} {tr('个')}
                    </button>
                  )}
                </div>
                <div className="between">
                  <small>
                    {tr('已选')} {selected.length} / {codeLimits.files} {tr('个 ·')}{' '}
                    {Math.ceil(bytes / 1024)} / 1024 KiB
                  </small>
                  <button className="link" disabled={busy || !selected.length} onClick={() => pick([])}>
                    {tr('清空选择')}
                  </button>
                </div>
              </>
            )}
            <p className="muted">
              {tr(
                '请先预览并排除敏感内容。提问时，所选文件的片段会发给本机 Claude 使用的模型。授权后本会话仅限工作台。更换或撤销后保留问答，但新对话不再引用旧问答。',
              )}
            </p>
            {running && <small>{tr('正在回答，撤销会中止当前任务。')}</small>}
            {reset ? (
              <div className="between">
                <button className="btn" onClick={() => confirm(false)}>
                  {tr('取消')}
                </button>
                <button className="btn" disabled={busy} onClick={() => save(true)}>
                  {tr('确认撤销')}
                </button>
              </div>
            ) : (
              <div className="between">
                {original && (
                  <button className="btn" disabled={busy} onClick={() => confirm(true)}>
                    {tr('撤销授权')}
                  </button>
                )}
                <button
                  className="btn primary grow"
                  disabled={busy || running || s?.archived || !selected.length || !catalog || unchanged}
                  onClick={() => save()}
                >
                  {file ? tr('授权并新建对话') : tr('确认授权')} {selected.length} {tr('个文件')}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </Dialog>
  )
}
