import { memoryKinds, type MemoryReview } from '../shared.ts'

export function MemoryReviews({
  items,
  total,
  disabled,
  paused,
  resolve,
}: {
  items: MemoryReview[]
  total: number
  disabled: boolean
  paused: boolean
  resolve: (id: string, accept: boolean) => void
}) {
  return (
    <section aria-label="记忆更正建议" className="memory-tip memory-reviews">
      <div className="between">
        <strong>待确认的更正 · {total}</strong>
        {total > items.length && <small>处理后显示其余 {total - items.length} 条</small>}
      </div>
      <small>
        {paused ? '记忆已暂停，恢复后可采纳。' : '采纳前继续使用原文。保留原文会移除这条建议。'}
      </small>
      {items.map((item) => (
        <article key={item.id}>
          <small>{memoryKinds[item.kind]}</small>
          <dl>
            <div>
              <dt>原文</dt>
              <dd>{item.before}</dd>
            </div>
            <div>
              <dt>建议</dt>
              <dd>{item.after}</dd>
            </div>
          </dl>
          <div className="memory-tools">
            <button
              type="button"
              className="btn"
              disabled={disabled}
              onClick={() => resolve(item.id, false)}
            >
              保留原文
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={disabled || paused}
              onClick={() => resolve(item.id, true)}
            >
              采纳更正
            </button>
          </div>
        </article>
      ))}
    </section>
  )
}
