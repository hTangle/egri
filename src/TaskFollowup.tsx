import { ArrowUpRight, CircleCheck, ListChecks } from 'lucide-react'
import { phaseLabels, type Phase } from '../server/work-progress.ts'
import { usePanel } from './Operations.tsx'
import { useUI } from './ui.tsx'
import { useTaskEvents } from './task-events.ts'
import './task-followup.css'

type Followup = { id: string; title: string; phase: Phase; step: string; response?: string }
export function TaskFollowup({ source }: { source: string }) {
  const { go, copy } = useUI()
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
          <span>{item.response ? '已回填' : phaseLabels[item.phase]}</span>
          <ArrowUpRight size={15} />
        </button>
        {item.response ? (
          <>
            <div className="task-response">{item.response}</div>
            <footer>
              <small>已核对 · 仅本人可见</small>
              <button className="link" onClick={() => copy(item.response!)}>
                复制回复
              </button>
            </footer>
          </>
        ) : (
          <small>{item.step}</small>
        )}
      </article>
    )
  }
  return (
    <section className="task-followup" aria-label="助手跟进">
      {info.items.slice(0, 2).map(card)}
      {info.items.length > 2 && (
        <details>
          <summary>其余 {info.items.length - 2} 项跟进</summary>
          {info.items.slice(2).map(card)}
        </details>
      )}
    </section>
  )
}
