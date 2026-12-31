import { tr } from './i18n.ts'
import { useEffect, useRef, useState } from 'react'
import type { RepositoryBranch, RepositoryInfo, RepositoryRemote, SharedRepository } from '../shared.ts'
import { requestCode } from './ProjectSources.tsx'
import { errorMessage } from './remote.ts'

type Option = { pinnedFrom?: string; branch?: string; remote?: RepositoryRemote; commit: string }
function idOf(r: Option) {
  return JSON.stringify([
    r.remote?.name,
    r.remote?.fingerprint,
    r.branch,
    r.pinnedFrom,
    r.branch ? undefined : r.commit,
  ])
}

export function RepositoryVersion({
  info,
  repo,
  change,
}: {
  info: RepositoryInfo
  repo: SharedRepository
  change: (repo: SharedRepository) => void
}) {
  const [loaded, setLoaded] = useState(new Map<string, RepositoryBranch[]>())
  const [loading, setLoading] = useState('')
  const [error, setError] = useState('')
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])
  async function discover(remote: RepositoryRemote) {
    const controller = new AbortController()
    request.current = controller
    setLoading(remote.name)
    setError('')
    try {
      const rows = await requestCode<RepositoryBranch[]>(
        { action: 'remoteHeads', directory: repo.directory, remote },
        controller.signal,
      )
      if (controller.signal.aborted) return
      setLoaded((prev) => new Map(prev).set(remote.name, rows))
      if (!rows.length) setError(tr('此远端没有可选分支。'))
    } catch (e) {
      if (!controller.signal.aborted) {
        setLoaded((prev) => new Map(prev).set(remote.name, []))
        setError(errorMessage(e))
      }
    } finally {
      if (!controller.signal.aborted) setLoading('')
    }
  }
  const local = info.branches.map((b) => ({ branch: b.name, commit: b.commit, remote: undefined }))
  const remoteOptions = info.remotes.flatMap((remote) =>
    (loaded.get(remote.name) ?? []).map((b) => ({
      branch: b.name,
      commit: b.commit,
      remote,
    })),
  )
  const snapshots: Option[] = (info.snapshots ?? []).map((v) => ({ pinnedFrom: v.name, commit: v.commit }))
  if (!repo.branch && repo.pinnedFrom && !snapshots.some((s) => idOf(s) === idOf(repo)))
    snapshots.unshift({ pinnedFrom: repo.pinnedFrom, commit: repo.commit })
  const fixed = { commit: repo.branch || repo.pinnedFrom ? info.commit : repo.commit }
  const options: Option[] = [...local, ...remoteOptions, ...snapshots, fixed]
  const selected = options.find((b) => idOf(b) === idOf(repo))
  const remote = repo.remote
  const missing =
    !!repo.branch &&
    !selected &&
    (!remote ||
      loaded.has(remote.name) ||
      !info.remotes.some((r) => r.name === remote.name && r.fingerprint === remote.fingerprint))
  return (
    <>
      <label>
        {tr('只读版本')}
        <select
          value={idOf(repo)}
          onChange={(e) => {
            const choice = options.find((b) => idOf(b) === e.target.value)
            if (choice)
              change({
                ...repo,
                pinnedFrom: choice.pinnedFrom,
                branch: choice.branch,
                remote: choice.remote,
                commit: choice.commit,
              })
          }}
        >
          {!repo.commit && (
            <option value={idOf(repo)} disabled>
              {tr('请选择分支')}
            </option>
          )}
          {!selected && repo.branch && (
            <option value={idOf(repo)} disabled>
              {remote ? tr('远端 ') + remote.name + '/' : tr('本地 ')}
              {repo.branch}
              {missing ? tr('（不可用）') : ''}
            </option>
          )}
          <optgroup label={tr('跟随本地分支')}>
            {local.map((b) => (
              <option value={idOf(b)} key={idOf(b)}>
                {tr('本地 ·')} {b.branch}
              </option>
            ))}
          </optgroup>
          {remoteOptions.length > 0 && (
            <optgroup label={tr('跟随远端分支')}>
              {remoteOptions.map((b) => (
                <option value={idOf(b)} key={idOf(b)}>
                  {tr('远端 ·')} {b.remote.name}/{b.branch}
                </option>
              ))}
            </optgroup>
          )}
          {(info.commit || (!repo.branch && repo.commit)) && (
            <option value={idOf(fixed)}>
              {tr('固定提交 ·')} {fixed.commit.slice(0, 8)}
            </option>
          )}
          {snapshots.length > 0 && (
            <optgroup label={tr('固定本地已有版本（不跟随更新）')}>
              {snapshots.map((s) => (
                <option key={idOf(s)} value={idOf(s)}>
                  {tr('固定 ·')} {s.pinnedFrom} · {s.commit.slice(0, 8)}
                </option>
              ))}
            </optgroup>
          )}
        </select>
      </label>
      {!!info.remotes.length && (
        <div className="repo-remotes">
          {info.remotes.map((r) => (
            <button
              type="button"
              className="link"
              key={r.name}
              disabled={!!loading}
              onClick={() => void discover(r)}
            >
              {loading === r.name
                ? tr('读取中…')
                : (loaded.has(r.name) ? tr('刷新') : tr('载入')) + ' ' + r.name + tr(' 远端分支')}
            </button>
          ))}
        </div>
      )}
      {error && <small role="alert">{error}</small>}
      {missing && (
        <small role="alert">{tr('原分支不可用或远端地址已变化，请重新选择。不会回退到旧版本。')}</small>
      )}
      <small>
        {!repo.commit
          ? tr('载入远端分支后，在上方选择要跟随的分支。')
          : repo.branch
            ? (remote
                ? tr('按需访问 Git 服务器，不切换本地分支。')
                : tr('按本机分支的提交读取，不自动拉取远端。')) +
              tr('后续提交自动对授权范围开放。') +
              (selected ? tr(' 当前 ') + selected.commit.slice(0, 8) : '')
            : tr('只读此提交，后续提交不会自动共享。')}
      </small>
    </>
  )
}
