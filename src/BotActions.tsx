import { tr } from './i18n.ts'
import { phaseLabels, type Phase } from '../server/work-progress.ts'
import { Panel, usePanel } from './Operations.tsx'
import { WorkLinks, PrivateResults } from './WorkLinks.tsx'
import { useEffect, useState } from 'react'
import { CheckSquare, BookPlus, Trash2, CornerUpRight } from 'lucide-react'
import { botRight } from '../shared.ts'
import type { Session } from '../shared.ts'
import { Dialog, useUI } from './ui.tsx'

function TrackedWork({ source }: { source: string }) {
  const { data, remote, go } = useUI()
  const { info, reload } = usePanel<{
    items: { id: string; phase: Phase; paused: boolean; closed?: boolean; title: string }[]
  }>('work?source=' + encodeURIComponent(source))
  const signal = JSON.stringify(
    remote.index?.sessions.map((s) => [
      s.id,
      s.thinking,
      s.pending,
      s.queuePaused,
      s.queuedCount,
      s.updated,
    ]),
  )
  useEffect(() => {
    reload()
  }, [signal, data.revision])
  const rows = info?.items.filter((w) => !w.closed && (!w.paused || w.phase === 'pending')) ?? []
  const item = rows.find((w) => w.phase === 'pending') ?? rows.find((w) => w.phase !== 'running') ?? rows[0]
  return item ? (
    <button className="link bot-action" title={item.title} onClick={() => go('tasks', item.id)}>
      {tr(phaseLabels[item.phase])}
      {rows.length > 1 ? ' · ' + rows.length + tr(' 项') : ''}
      <CornerUpRight size={14} />
    </button>
  ) : null
}

export function BotActions({
  session,
  answer,
  origin,
}: {
  origin?: string
  session: Session
  answer?: string
}) {
  const { data, open } = useUI()
  const bot = data.bots.find((b) => b.id === session.bot)
  if (!bot || session.groupRoom || session.archived || session.links.some((l) => l.group)) return null
  const tasks = session.tasks ?? []
  return (
    <>
      <button
        type="button"
        className="link bot-action"
        onClick={() => open({ type: 'botAction', origin, id: session.id, answer })}
      >
        <CheckSquare size={14} />
        {answer ? tr('跟踪任务') : tr('任务 · ') + tasks.filter((t) => !t.done).length}
      </button>
      {!answer &&
        data.runtime &&
        data.me.id === 'admin' &&
        data.me.role === 'admin' &&
        session.owner === 'admin' &&
        tasks.some((t) => !t.done) && <TrackedWork source={session.id} />}
      {answer && origin && data.runtime && (
        <button
          type="button"
          className="link bot-action"
          onClick={() =>
            open({ type: 'handoff', id: session.id, text: answer, ref: origin, from: 'answer' })
          }
        >
          <CornerUpRight size={14} />
          {tr('转到开发')}
        </button>
      )}
      {answer &&
        botRight(data.me, bot.id, 'skill') &&
        (bot.backend !== 'personal' || data.me.id === 'admin') && (
          <button
            type="button"
            className="link bot-action"
            onClick={() => open({ type: 'team', id: bot.id, answer })}
          >
            <BookPlus size={14} />
            {bot.backend === 'personal' ? tr('创建技能') : tr('起草团队技能')}
          </button>
        )}
    </>
  )
}

export function BotActionDialog({
  session,
  answer,
  origin,
}: {
  origin?: string
  session: Session
  answer?: string
}) {
  const { data, act, open } = useUI()
  const [draft, edit] = useState(answer || '')
  const [busy, setBusy] = useState(false)
  const bot = data.bots.find((b) => b.id === session.bot)
  if (!bot || session.groupRoom || session.archived || session.links.some((l) => l.group)) return null
  const tasks = session.tasks ?? []
  async function save() {
    if (busy || !draft.trim()) return
    setBusy(true)
    try {
      if (await act('task', { id: session.id, title: draft, origin })) edit('')
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog title={tr('跟踪任务')}>
      {data.runtime && (
        <Panel title={tr('当前会话的开发进度')}>
          {session.inbox === 'feishu' && bot.backend === 'personal' && data.me.id === 'admin' && (
            <PrivateResults source={session.id} />
          )}
          <WorkLinks source={session.id} />
        </Panel>
      )}
      <form
        className="body stack"
        onSubmit={(e) => {
          e.preventDefault()
          void save()
        }}
      >
        <p className="muted">{tr('任务保存在当前会话。对话模型可以结合最新清单帮你跟进。')}</p>
        {tasks.map((t) => (
          <div className="between task-line" key={t.id}>
            <label className="check">
              <input
                type="checkbox"
                checked={t.done}
                onChange={(e) => act('task', { id: session.id, task: t.id, done: e.target.checked })}
              />
              {t.done ? <s>{t.title}</s> : t.title}
            </label>
            {data.runtime && !t.done && (
              <button
                className="icon"
                type="button"
                title={tr('转到开发会话')}
                onClick={() =>
                  open({ type: 'handoff', id: session.id, text: t.title, ref: t.id, from: 'task' })
                }
              >
                <CornerUpRight size={16} />
              </button>
            )}
            <button
              className="icon"
              type="button"
              title={tr('移除任务')}
              onClick={() => act('task', { id: session.id, task: t.id, remove: true })}
            >
              <Trash2 size={15} />
            </button>
          </div>
        ))}
        <label>
          {tr('任务内容')}
          <textarea required rows={3} value={draft} onChange={(e) => edit(e.target.value)} />
        </label>
        <small>
          {draft.length} {tr('/ 240 字')}
        </small>
        <button className="btn primary" disabled={busy || !draft.trim() || draft.length > 240}>
          {tr('添加任务')}
        </button>
      </form>
    </Dialog>
  )
}
