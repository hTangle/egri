import { dateLocale, tr } from './i18n.ts'
import { useEffect, useState } from 'react'
import { ChevronRight, RotateCcw } from 'lucide-react'
import type { RemoteSession, TurnFile, TurnFilePreview } from '../shared.ts'
import { nativeRequest, errorMessage } from './remote.ts'
import './turn-files.css'

export function TurnFiles({ session: s }: { session: RemoteSession }) {
  const [rows, setRows] = useState<TurnFile[]>()
  const [selected, select] = useState<TurnFile>()
  const [preview, setPreview] = useState<TurnFilePreview>()
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [group, showGroup] = useState<(TurnFile & TurnFilePreview)[]>()
  async function batch(turn: string, confirm: boolean) {
    const files = confirm ? group : rows?.filter((r) => r.turn === turn)
    if (!files?.length || busy) return
    if (
      confirm &&
      !window.confirm(
        tr('将按清单恢复 ') +
          files.length +
          tr(' 个文件，删除其中本轮新增的文件。未捕获的改动不会恢复。确认继续？'),
      )
    )
      return
    setBusy(true)
    setNotice('')
    try {
      const result = await nativeRequest<{
        restored: string[]
        remaining: string[]
        previews?: (TurnFile & TurnFilePreview)[]
      }>('turnGroup', { id: s.id, turn, versions: files.map((f) => f.version), confirm })
      showGroup(result.previews)
      if (confirm) {
        setRows((rs) => rs?.filter((r) => r.turn !== turn || !result.restored.includes(r.path)))
        setNotice(
          tr('已恢复 ') +
            (result.restored.join(tr('、')) || tr('0 项')) +
            (result.remaining.length ? tr('。中途停止，未恢复 ') + result.remaining.join(tr('、')) : ''),
        )
      }
    } catch (e) {
      setNotice(errorMessage(e))
      showGroup(undefined)
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => {
    const ctrl = new AbortController()
    nativeRequest<TurnFile[]>('turnFiles', { id: s.id }, ctrl.signal).then(setRows, (e) => {
      if (!ctrl.signal.aborted) setNotice(errorMessage(e))
    })
    return () => ctrl.abort()
  }, [s.id, s.thinking])
  async function review(file: TurnFile) {
    setBusy(true)
    setNotice('')
    setPreview(undefined)
    select(file)
    try {
      setPreview(await nativeRequest('previewTurnFile', { id: s.id, version: file.version }))
    } catch (e) {
      setNotice(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  async function restore(file: TurnFile) {
    if (
      !window.confirm(
        (file.kind === '新增' ? tr('将删除本轮新增文件') : tr('将恢复到本轮开始前')) +
          tr('「') +
          file.path +
          tr('」。此操作不会回退其他文件或会话。确认继续？'),
      )
    )
      return
    setBusy(true)
    try {
      await nativeRequest('restoreTurnFile', { id: s.id, version: file.version, confirm: true })
      setNotice(tr('已恢复 ') + file.path)
      setRows((rows) => rows?.filter((r) => r.version !== file.version))
      select(undefined)
    } catch (e) {
      setNotice(errorMessage(e))
      setPreview(undefined)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="turn-files">
      {notice && <p role="status">{notice}</p>}
      {group ? (
        <>
          <button className="link" disabled={busy} onClick={() => showGroup(undefined)}>
            {tr('‹ 返回全部轮次')}
          </button>
          <p>
            {tr('核对本轮已捕获的')} {group.length} {tr('个文件。未记录的文件、外部服务和对话不会回退。')}
          </p>
          {group.map((row) => (
            <details key={row.version}>
              <summary>
                {row.kind} · {row.path} {row.reason}
              </summary>
              <pre>{row.diff}</pre>
            </details>
          ))}
          <button
            className="btn"
            disabled={
              busy ||
              group.some((r) => !!r.reason) ||
              !s.active ||
              s.thinking ||
              ['plan', 'read-only'].includes(s.permission ?? '')
            }
            onClick={() => batch(group[0].turn, true)}
          >
            {tr('恢复本轮已捕获文件')}
          </button>
        </>
      ) : !selected ? (
        <>
          <p>
            {tr(
              '按时间展示任务期间的工作区变化，包含手动编辑。仅记录受支持的文本，最多保留 7 天、500 个文件版本或 64 MiB。单文件上限 256 KiB，扫描最多 4,000 个文件、24 MiB，每轮最多记录 100 个变更、8 MiB。',
            )}
          </p>
          {s.snapshotNote && <small>{s.snapshotNote}</small>}
          {!rows?.length && (
            <p>
              {rows
                ? tr('暂无可查看的文件变更。快照从功能启用后的新轮次开始记录。')
                : !notice && tr('正在读取快照…')}
            </p>
          )}
          {rows?.map((r, i) => (
            <div key={r.version}>
              {rows[i - 1]?.turn !== r.turn && (
                <h4>
                  {new Date(r.created).toLocaleString(dateLocale())} · #{r.turn.slice(0, 7)}{' '}
                  {r.concurrent ? tr(' · 同时有其他任务') : ''}{' '}
                  <button className="link" disabled={busy} onClick={() => batch(r.turn, false)}>
                    {tr('预览整轮')}
                  </button>
                </h4>
              )}
              <button className="turn-file" disabled={busy} onClick={() => review(r)}>
                <small>{r.kind}</small>
                <span>{r.path}</span>
                <ChevronRight size={16} />
              </button>
            </div>
          ))}
        </>
      ) : (
        <>
          <button
            className="link"
            disabled={busy}
            onClick={() => {
              select(undefined)
              setNotice('')
            }}
          >
            {tr('‹ 返回全部轮次')}
          </button>
          <h4>
            {selected.kind} · {selected.path}
          </h4>
          {preview && (
            <>
              <pre>
                {preview.diff.split('\n').map((line, i) => (
                  <span
                    key={i}
                    className={line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : ''}
                  >
                    {line + '\n'}
                  </span>
                ))}
              </pre>
              {preview.reason ? (
                <p role="alert">{preview.reason}</p>
              ) : s.thinking ||
                !s.active ||
                s.queuedCount ||
                ['plan', 'read-only'].includes(s.permission ?? '') ? (
                <p>{tr('当前会话只可预览，请在可写且空闲时恢复。')}</p>
              ) : (
                <button className="btn" disabled={busy} onClick={() => restore(selected)}>
                  <RotateCcw size={15} />
                  {selected.kind === '新增' ? tr('删除本轮新增文件') : tr('恢复到本轮开始前')}
                </button>
              )}
            </>
          )}
        </>
      )}
    </div>
  )
}
