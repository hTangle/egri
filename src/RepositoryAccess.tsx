import { useEffect, useState } from 'react'
import { ChevronDown, ChevronRight, FolderGit2, FolderPlus, RefreshCw, ShieldCheck } from 'lucide-react'
import type { SharedRepository, RepositoryInfo as Info } from '../shared.ts'
import { projectName } from './sessions.ts'
import { errorMessage } from './remote.ts'
import { requestCode } from './ProjectSources.tsx'
import { RepositoryVersion } from './RepositoryVersion.tsx'
import { Badge, Toggle, useUI } from './ui.tsx'
import './repository-access.css'

export function normalizedRepositories(rows: SharedRepository[]) {
  return rows.map((r) => ({
    ...r,
    name: r.name.trim(),
    groups: [...new Set(r.groups.map((g) => g.trim()).filter(Boolean))],
  }))
}

function RepositoryEditor({
  directory,
  defaultVisible,
  saved,
  pick,
  change,
}: {
  directory: string
  defaultVisible: boolean
  saved?: SharedRepository
  pick: (directory: string) => void
  change: (repo?: SharedRepository) => void
}) {
  const { data } = useUI()
  const [info, setInfo] = useState<Info>()
  const [error, setError] = useState('')
  const [version, refresh] = useState(0)
  useEffect(() => {
    const ctrl = new AbortController()
    setInfo(undefined)
    setError('')
    void requestCode<Info>({ action: 'shareInfo', directory }, ctrl.signal)
      .then((r) => {
        if (!ctrl.signal.aborted) setInfo(r)
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) setError(errorMessage(e))
      })
    return () => ctrl.abort()
  }, [directory, version])
  const repo = saved ?? {
    directory,
    commit: info?.commit ?? '',
    branch: info?.current,
    name: projectName(directory)
      .replace(/[^\p{L}\p{N}_.-]/gu, '-')
      .replace(/^[.-]+/u, '')
      .slice(0, 64),
    visible: defaultVisible,
    members: [],
    groups: [],
  }
  const hasExceptions = !!(repo.members.length || repo.groups.some((g) => g.trim()))
  const members = data.members.filter((m) => (m.enabled && m.ids.feishu) || repo.members.includes(m.id))
  const label = repo.visible ? '排除' : '允许'
  return (
    <div className="repo-editor">
      <small className="repo-path">{directory}</small>
      <div className="between">
        <small>
          {repo.branch
            ? (repo.remote ? repo.remote.name + '/' : '本地 · ') + repo.branch
            : repo.commit
              ? '只读版本 · ' + repo.commit.slice(0, 8)
              : error
                ? '当前不可用'
                : info?.children
                  ? '请选择一个 Git 仓库'
                  : info
                    ? '本地暂无提交'
                    : '读取 Git 提交中…'}
          {!!repo.commit &&
            !repo.branch &&
            info?.commit === repo.commit &&
            ' · ' + info.files + ' 个候选文件'}
        </small>
        <button
          className="icon"
          type="button"
          title="刷新提交"
          aria-label="刷新提交"
          onClick={() => refresh((n) => n + 1)}
        >
          <RefreshCw size={14} />
        </button>
      </div>
      {error && <small role="alert">{error}</small>}
      {info?.rootUnavailable && <small>当前目录的 Git 信息不可用，仍可选择下方的子仓库。</small>}
      {info?.children &&
        (info.children.length ? (
          <>
            <small>
              此目录下有 {info.children.length} 个一级子仓库。父子仓库分别设置权限，
              {defaultVisible ? '未单独设置的子仓库默认开放。' : '未单独设置的子仓库默认不可见。'}
            </small>
            {info.children.map((d) => (
              <button type="button" key={d} className="link subproject" onClick={() => pick(d)}>
                <FolderGit2 size={15} />
                {projectName(d)}
              </button>
            ))}
          </>
        ) : (
          <small>未发现直接子仓库。可通过「添加本机目录」选择 Git 仓库根目录。</small>
        ))}
      {info && !info.children && !info.commit && !info.branches.length && !info.remotes.length && (
        <small>当前尚无可选版本。请先提交代码或配置 SSH / HTTPS 远端。</small>
      )}
      {info && !!(info.commit || info.branches.length || info.remotes.length) && (
        <>
          {defaultVisible && !saved && (
            <small>当前跟随全局设置。修改下方选项后，此仓库将单独使用所选版本和范围。</small>
          )}
          <RepositoryVersion info={info} repo={repo} change={change} />
        </>
      )}
      {info?.commit && saved && !saved.branch && saved.commit !== info.commit && (
        <button
          className="link"
          type="button"
          onClick={() => change({ ...repo, pinnedFrom: undefined, commit: info.commit })}
        >
          改用当前提交 {info.commit.slice(0, 8)}
        </button>
      )}
      {repo.commit && (
        <>
          <small style={{ overflowWrap: 'anywhere' }}>
            {repo.branch ? '上次选择的提交 · 回答时按分支重新锁定' : '锁定提交'} <code>{repo.commit}</code>
          </small>
          <div className="between">
            <strong>默认可见</strong>
            <Toggle
              label={projectName(directory) + ' 默认可见'}
              on={repo.visible}
              change={(visible) => {
                if (hasExceptions && !window.confirm('切换默认值会清空此仓库的成员和群例外，是否继续？'))
                  return
                change({ ...repo, visible, members: [], groups: [] })
              }}
            />
          </div>
          <p>
            {repo.visible
              ? '已绑定的成员和已启用问答的群可查，包括以后新增的成员和群。'
              : '默认不可见。只有下方允许的成员或群可以查询。'}
          </p>
          <label>
            问答名称
            <input
              value={repo.name}
              maxLength={64}
              onChange={(e) => change({ ...repo, name: e.target.value })}
            />
          </label>
          <label>
            业务关键词（可选）
            <input
              value={repo.description ?? ''}
              placeholder="如 发票 invoice，支付 payment"
              maxLength={240}
              onChange={(e) => change({ ...repo, description: e.target.value || undefined })}
            />
          </label>
          <small>帮助助手从有权限的仓库里定位业务。可用逗号分隔中文名称和对应的代码关键词。</small>
          <div className="repo-members">
            <strong>{label}成员</strong>
            {!members.length && <small>还没有绑定飞书的成员</small>}
            {members.map((m) => (
              <label className="check" key={m.id}>
                <input
                  type="checkbox"
                  checked={repo.members.includes(m.id)}
                  onChange={(e) =>
                    change({
                      ...repo,
                      members: e.target.checked
                        ? [...repo.members, m.id]
                        : repo.members.filter((id) => id !== m.id),
                    })
                  }
                />
                {m.name}
                {!m.enabled || !m.ids.feishu ? '（未绑定或已停用）' : ''}
              </label>
            ))}
          </div>
          <label>
            {label}群聊
            <textarea
              rows={2}
              placeholder="填写飞书群 ID，每行一个"
              value={repo.groups.join('\n')}
              onChange={(e) => change({ ...repo, groups: e.target.value.split('\n') })}
            />
          </label>
          <small>
            在群里 @ 机器人发送 !id 获取群 ID。
            {repo.visible
              ? '被排除的成员不能提问，但仍能看到群里其他人的答复。要限制全群，请排除该群。'
              : '成员授权仅限私聊。群授权需要开启群问答，全群均可查看答复。'}
          </small>
        </>
      )}
      {saved && (
        <button type="button" className="btn" onClick={() => change()}>
          {defaultVisible ? '恢复为跟随默认开放' : '恢复为全部不可见'}
        </button>
      )}
    </div>
  )
}

export function RepositoryAccess({
  rows,
  change,
  defaultVisible,
  setDefaultVisible,
}: {
  rows: SharedRepository[]
  change: (rows: SharedRepository[]) => void
  defaultVisible: boolean
  setDefaultVisible: (value: boolean) => void
}) {
  const { remote, notify } = useUI()
  const [selected, choose] = useState('')
  const [query, filter] = useState('')
  const [choosing, setChoosing] = useState(false)
  const machine = remote.index?.machines.find((m) => m.id === 'local')
  const roots = machine?.roots ?? []
  async function addProject() {
    setChoosing(true)
    try {
      const result = await remote.api.request<{ directory?: string }>('chooseProject')
      if (result.directory) {
        filter('')
        choose(result.directory)
        remote.refresh()
      }
    } catch (error) {
      notify(errorMessage(error))
    } finally {
      setChoosing(false)
    }
  }
  const directories = [
    ...new Set([...roots, ...rows.map((r) => r.directory), ...(selected ? [selected] : [])]),
  ]
  const matches = directories.filter((d) => d.toLowerCase().includes(query.toLowerCase().trim()))
  return (
    <section className="repo-access">
      <div className="between">
        <h4>
          <FolderGit2 />
          仓库可见性
        </h4>
        <Badge state="gray">仅只读问答</Badge>
      </div>
      <div className="between">
        默认开放代码仓库
        <Toggle label="默认开放代码仓库" on={defaultVisible} change={setDefaultVisible} />
      </div>
      <p>
        {defaultVisible
          ? '已绑定成员和已启用问答的群可查本机已登记项目及一级 Git 子仓库，包含以后新增的仓库。自动创建的练习目录除外。默认查本地最新提交，指定版本时查本机已有的对应快照。'
          : '仅单独授权的仓库可查，新增仓库默认不可见。'}
        单仓设置优先，群里请 @ 机器人。
      </p>
      {directories.length > 5 && (
        <input
          type="search"
          placeholder="搜索本机项目"
          value={query}
          onChange={(e) => filter(e.target.value)}
        />
      )}
      {!matches.length && <small>{query ? '没有匹配的项目' : '请先从侧栏添加本机 Git 项目。'}</small>}
      <div className="repo-list">
        {matches.map((directory) => {
          const repo = rows.find((r) => r.directory === directory)
          const name = projectName(directory)
          const open = selected === directory
          const scratch = machine?.playground
          const inherit =
            defaultVisible && !(scratch && (directory === scratch || directory.startsWith(scratch + '/')))
          const count = (repo?.members.length ?? 0) + (repo?.groups.filter((g) => g.trim()).length ?? 0)
          return (
            <div key={directory} className="repo-item">
              <button
                type="button"
                className="repo-row"
                aria-expanded={open}
                title={directory}
                onClick={() => choose(open ? '' : directory)}
              >
                {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                <strong>{name}</strong>
                <span className={(repo?.visible ?? inherit) ? 'visible' : ''}>
                  {repo
                    ? repo.visible
                      ? '默认可见'
                      : '默认不可见'
                    : inherit
                      ? '跟随默认开放'
                      : '默认不可见'}
                  {count > 0 && ' · ' + count + ' 个例外'}
                </span>
              </button>
              {open && (
                <RepositoryEditor
                  directory={directory}
                  defaultVisible={inherit}
                  saved={repo}
                  pick={(d) => {
                    filter('')
                    choose(d)
                  }}
                  change={(next) => {
                    const others = rows.filter((r) => r.directory !== directory)
                    change(next ? [...others, next] : others)
                  }}
                />
              )}
            </div>
          )
        })}
      </div>
      {machine?.canPickProject && (
        <button type="button" className="link" disabled={choosing} onClick={addProject}>
          <FolderPlus size={15} />
          添加本机目录
        </button>
      )}
      <small className="repo-note">
        <ShieldCheck size={14} />
        保存智能体后生效。仅读取已提交代码，相关片段会发送给当前模型。请确认仓库允许共享。
      </small>
    </section>
  )
}
