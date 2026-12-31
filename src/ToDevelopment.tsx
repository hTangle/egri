import { tr } from './i18n.ts'
import { useEffect, useRef, useState } from 'react'
import type { RemoteDetail, Session, GroupRequest } from '../shared.ts'
import { remoteAgents, platformNames } from '../shared.ts'
import { Dialog, useUI } from './ui.tsx'
import { projectName, sessionTitle } from './sessions.ts'
import { errorMessage } from './remote.ts'

export default function ToDevelopment({
  session,
  text,
  from,
  review,
  origin,
  dismiss,
}: {
  dismiss?: () => void
  origin?: string
  session?: Pick<Session, 'id' | 'codeVersion'>
  review?: GroupRequest
  text: string
  from: 'task' | 'answer' | 'question' | 'group'
}) {
  const { drafts, remote, selectRemote, notify, open, act } = useUI()
  const [target, pick] = useState('')
  const [content, edit] = useState(text)
  const [busy, setBusy] = useState(false)
  const active = useRef(true)
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  const sessions = (remote.index?.sessions ?? [])
    .filter(
      (s) =>
        s.active &&
        !s.plugin &&
        !s.archived &&
        !s.local &&
        ((!review && from !== 'question') || !s.links.length),
    )
    .sort((a, b) => b.updated - a.updated)
  const selected = sessions.find((s) => s.id === target)
  const locked = !!(session?.codeVersion && selected?.links.length)
  const key = 'remote/' + target
  const prior = drafts.get(key)
  const combined = (prior ? prior + '\n\n' : '') + content.trim()
  const channels = selected?.links.map((p) => tr(platformNames[p])).join(tr('、'))
  async function transfer() {
    if (!selected || busy || locked || !content.trim() || combined.length > 32000) return
    setBusy(true)
    try {
      const { session: current, reviewDraft } = await remote.api.request<RemoteDetail>('detail', {
        id: target,
      })
      if (!active.current) return
      if (
        !current.active ||
        current.archived ||
        current.local ||
        current.id !== target ||
        current.links.join() !== selected.links.join() ||
        prior !== drafts.get(key)
      ) {
        remote.refresh()
        return notify(tr('目标会话、私聊关联或草稿已变化，请重新核对'))
      }
      // Transfer only the reviewed text. Neither the bot nor this dialog can submit a CLI request.
      if (reviewDraft && (review || !reviewDraft.personal))
        return notify(tr('目标会话已有群写入草稿，请先发送或丢弃该草稿'))
      if (review) {
        const approved = await act('group-decision', {
          id: review.id,
          action: 'draft',
          target,
          text: combined,
        })
        if (!approved || !active.current) return
        drafts.delete(key)
      } else if (session && origin) {
        if (reviewDraft && !confirm(tr('目标会话已有交接草稿，确认追加？'))) return
        const result = await act('work', {
          op: 'draft',
          source: session.id,
          target,
          text: combined,
          revision: reviewDraft?.revision,
          access: selected.feishuAccess?.revision ?? '',
          epoch: session.codeVersion ?? '',
          [from]: origin,
        })
        if (!result) return
        drafts.delete(key)
      } else {
        drafts.set(key, combined)
      }
      selectRemote(target)
      notify(tr('已放入开发草稿，请核对后发送'))
    } catch (e) {
      if (active.current) notify(errorMessage(e))
    } finally {
      if (active.current) setBusy(false)
    }
  }
  return (
    <Dialog onDismiss={dismiss} title={review ? tr('审核群写入申请') : tr('转到开发会话')}>
      <form
        className="body stack"
        onSubmit={(e) => {
          e.preventDefault()
          void transfer()
        }}
      >
        {review && (
          <div className="group">
            <strong>
              {tr('飞书群 ·')} {review.chat}
            </strong>
            <p>
              {tr('申请人')} {review.sender}
            </p>
            <p>
              {tr(
                '请核对申请内容。批准后，审核文字和已有草稿会一起保存在本机，仍需你在开发会话中手动发送。结果不会自动发到群里。',
              )}
            </p>
          </div>
        )}
        <label>
          {tr('目标开发会话')}
          <select required value={target} disabled={busy} onChange={(e) => pick(e.target.value)}>
            <option value="">{tr('请选择项目和会话')}</option>
            {sessions.map((s) => (
              <option key={s.id} value={s.id}>
                {projectName(s.directory)} · {remoteAgents[s.agent]} · {sessionTitle(s)}
                {s.thinking ? tr('（执行中）') : ''}
              </option>
            ))}
          </select>
        </label>
        {selected && (
          <small style={{ overflowWrap: 'anywhere' }}>
            {selected.directory} · {selected.id.slice(-8)}
          </small>
        )}
        {!sessions.length && <p>{remote.error || tr('请先在会话列表新建或恢复开发会话。')}</p>}
        <label>
          {review
            ? tr('申请内容')
            : from === 'question'
              ? tr('本人任务草稿（请补充图片或引用中的必要信息）')
              : from === 'task'
                ? tr('任务内容')
                : tr('答复内容')}
          <textarea
            rows={7}
            value={content}
            disabled={busy}
            onChange={(e) => edit(e.target.value)}
            required
          />
        </label>
        {channels && (
          <p role="alert" className="error">
            {locked
              ? tr('该来源涉及项目资料，请选择未绑定私聊的开发会话。')
              : tr('发送后的消息和回复会同步到') + channels + tr('私聊。')}
          </p>
        )}
        <p className="muted">
          {tr('只把上面的文字')}
          {prior ? tr('追加到现有') : tr('放入')}
          {tr('草稿。请核对指令和敏感内容，之后在开发会话里手动发送。')}
        </p>
        <small>
          {combined.length} {tr('/ 32000 字')}
          {prior ? tr('，包含原有草稿') : ''}
        </small>
        <div className="between">
          <button type="button" className="btn" disabled={busy} onClick={dismiss ?? (() => open(null))}>
            {tr('取消')}
          </button>
          <button
            className="btn primary"
            disabled={!selected || busy || locked || !content.trim() || combined.length > 32000}
          >
            {review ? tr('批准并转为草稿') : prior ? tr('追加到草稿') : tr('放入开发草稿')}
          </button>
        </div>
      </form>
    </Dialog>
  )
}
