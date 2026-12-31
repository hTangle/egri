import { tr } from './i18n.ts'
import { useState } from 'react'
import { MessageCircleQuestion } from 'lucide-react'
import type { AgentQuestion, QuestionAnswer } from '../shared.ts'
import type { Controls } from './RemoteTools.tsx'
import './question.css'

export function QuestionCard({
  id,
  questions,
  busy,
  invoke,
}: Controls & { id: string; questions: AgentQuestion[] }) {
  const [answers, set] = useState<QuestionAnswer[]>(() => questions.map(() => ({ selected: [] })))
  const [submitted, submit] = useState(false)
  function update(i: number, answer: QuestionAnswer) {
    set((values) => values.map((v, j) => (i === j ? answer : v)))
  }
  const valid = answers.map((a, i) => {
    const q = questions[i]
    const count = a.selected.length + (a.text?.trim() ? 1 : 0)
    return count >= (q.min ?? 1) && count <= (q.max ?? (q.multiSelect ? q.options.length + 1 : 1))
  })
  const complete = valid.every(Boolean)
  const [failed, fail] = useState(false)
  async function send(skip: boolean) {
    if (busy || submitted || (!skip && !complete)) return
    fail(false)
    submit(true)
    const payload = answers.map((a) => ({ selected: a.selected, text: a.text?.trim() || undefined }))
    if (!(await invoke('answer', { request: id, answers: skip ? null : payload }))) {
      submit(false)
      fail(true)
    }
  }
  return (
    <form
      className="question-card"
      tabIndex={-1}
      onSubmit={(event) => {
        event.preventDefault()
        void send(false)
      }}
    >
      <div className="question-heading">
        <MessageCircleQuestion size={18} />
        {tr('等待你的回答')}
        {questions.length > 1 && (
          <small role="status">
            {tr('已完成')} {valid.filter(Boolean).length} / {questions.length} {tr('项')}
          </small>
        )}
      </div>
      {questions.map((q, i) => {
        const answer = answers[i]
        return (
          <fieldset key={i} disabled={busy || submitted}>
            <legend>
              {questions.length > 1 && i + 1 + ' / ' + questions.length + ' · '}
              {q.header || tr('问题')}
              {q.min === 0 && tr(' · 可选')}
              {q.multiSelect && tr(' · 可多选')}
              {q.multiSelect && q.min != null && q.min > 1 && tr(' · 至少选 ') + q.min + tr(' 项')}
              {q.multiSelect && q.max != null && tr(' · 最多选 ') + q.max + tr(' 项')}
            </legend>
            <strong>{q.question}</strong>
            {q.options.map((o, j) => {
              const checked = answer.selected.includes(j)
              return (
                <label key={j} className="question-option">
                  <input
                    type={q.multiSelect ? 'checkbox' : 'radio'}
                    name={id + '-' + i}
                    checked={checked}
                    onChange={() =>
                      update(
                        i,
                        q.multiSelect
                          ? {
                              ...answer,
                              selected: checked
                                ? answer.selected.filter((n) => n !== j)
                                : [...answer.selected, j],
                            }
                          : { selected: [j] },
                      )
                    }
                  />
                  <span>
                    <b>{o.label}</b>
                    {o.description && <small>{o.description}</small>}
                    {o.preview && <pre>{o.preview}</pre>}
                  </span>
                </label>
              )
            })}
            {q.custom && (
              <textarea
                rows={q.options.length ? 1 : 2}
                maxLength={4096}
                aria-label={tr('自行回答第 {0} 题', i + 1)}
                value={answer.text ?? ''}
                placeholder={q.options.length ? tr('也可以自己填写答案…') : tr('输入回答…')}
                onChange={(event) =>
                  update(i, {
                    text: event.target.value,
                    selected: q.multiSelect || !event.target.value.trim() ? answer.selected : [],
                  })
                }
              />
            )}
          </fieldset>
        )
      })}
      {failed && <p role="alert">{tr('未确认提交结果，答案已保留。请核对请求状态。')}</p>}
      <div className="question-actions">
        {!complete && questions.length > 1 && (
          <button
            className="link"
            type="button"
            onClick={(event) => {
              const field = event.currentTarget.form?.querySelectorAll('fieldset')[valid.indexOf(false)]
              field?.scrollIntoView({ block: 'start' })
              field?.querySelector<HTMLElement>('input,textarea')?.focus({ preventScroll: true })
            }}
          >
            {tr('查看未完成项')}
          </button>
        )}
        <button type="button" className="btn" disabled={busy || submitted} onClick={() => void send(true)}>
          {tr('跳过')}
        </button>
        <button className="btn primary" disabled={busy || submitted || !complete}>
          {tr('提交回答')}
        </button>
      </div>
    </form>
  )
}
