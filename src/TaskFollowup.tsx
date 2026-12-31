import { tr } from './i18n.ts'
import { ArrowUpRight, CircleCheck, ListChecks } from 'lucide-react'
import { phaseLabels, type Phase } from '../server/work-progress.ts'
import { usePanel } from './Operations.tsx'
import { useUI } from './ui.tsx'
import { useTaskEvents } from './task-events.ts'
import './task-followup.css'

type Followup = {
  id: string
  target?: string
  title: string
  phase: Phase
  step: string
  response?: string
}
export function TaskFollowup({ source }: { source: string }) {
  const { go, copy, selectRemote } = useUI()
  const { info, reload } = usePanel<{ items: Followup[] }>(
    'task-followup?source=' + encodeURIComponent(source),
  )
  useTaskEvents(reload)
  if (!info?.items.length) return null
  const card = (item: Followup) => {
    const Icon = item.response ? CircleCheck : ListChecks
    return (
      <article key={item.id}>
        <button onClick={() => go('tasks', item.id)}>
          <Icon size={17} />
          <strong>{item.title}</strong>
          <span>{item.response ? tr('已回填') : tr(phaseLabels[item.phase])}</span>
          <ArrowUpRight size={15} />
        </button>
        {item.response ? (
          <>
            <div className="task-response">{item.response}</div>
            <footer>
              <small>{tr('已核对 · 仅本人可见')}</small>
              <button className="link" onClick={() => copy(item.response!)}>
                {tr('复制回复')}
              </button>
            </footer>
          </>
        ) : (
          <>
            <small>{item.step && tr(item.step)}</small>
            {item.target && (
              <footer>
                <button className="link" onClick={() => selectRemote(item.target!)}>
                  {item.phase === 'pending' ? tr('前往处理') : tr('查看执行现场')}{' '}
                  <ArrowUpRight size={14} />
                </button>
              </footer>
            )}
          </>
        )}
      </article>
    )
  }
  return (
    <section className="task-followup" aria-label={tr('助手跟进')}>
      {info.items.slice(0, 2).map(card)}
      {info.items.length > 2 && (
        <details>
          <summary>
            {tr('其余')} {info.items.length - 2} {tr('项跟进')}
          </summary>
          {info.items.slice(2).map(card)}
        </details>
      )}
    </section>
  )
}
