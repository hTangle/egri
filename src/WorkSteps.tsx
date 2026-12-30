import { useState } from 'react'
import { useUI } from './ui.tsx'
import { stageNames, phaseLabels, type workProgress } from '../server/work-progress.ts'
import type { Work } from '../server/work.ts'

export type Progress = ReturnType<typeof workProgress> & {
  stage: 'develop' | 'verify'
  verification?: Work['verification']
  previous?: (NonNullable<Work['previous']>[number] & { result?: string })[]
}
export function WorkSteps({
  w,
  reload,
}: {
  w: Progress & {
    id: string
    target: string
    revision: string
    closed?: boolean
    title: string
    note?: string
    reply?: string
  }
  reload: () => void
}) {
  const { act, selectRemote, notify, drafts, pictureDrafts } = useUI()
  const [stage, prepare] = useState<'develop' | 'verify'>()
  const [busy, setBusy] = useState(false)
  const change = async (op: 'next' | 'watch', values: object) => {
    if (busy) return
    if (
      op === 'next' &&
      (drafts.get('remote/' + w.target) || pictureDrafts.get('remote/' + w.target)?.length)
    )
      return notify('请先处理开发会话里的输入草稿')
    setBusy(true)
    try {
      if (await act('work', { id: w.id, revision: w.revision, op, ...values })) {
        if (op === 'next') selectRemote(w.target)
        else reload()
      }
    } finally {
      setBusy(false)
    }
  }
  const idle = !w.closed && !['queued', 'draft', 'running'].includes(w.state)
  return (
    <section className="stack work-steps">
      <div className="between">
        <strong>
          {phaseLabels[w.phase]}
          {w.paused && !w.closed ? ' · 跟踪已暂停' : ''}
        </strong>
        {!w.closed && (
          <button
            type="button"
            className="link"
            disabled={busy}
            onClick={() => change('watch', { paused: !w.paused })}
          >
            {w.paused ? '恢复跟踪' : '暂停跟踪'}
          </button>
        )}
      </div>
      <small>{w.paused && !w.closed ? '仅暂停跟踪，不影响执行或审批。' : w.step}</small>
      {w.rounds.map((r, i) => {
        const previous = w.previous?.[i]
        const verdict = previous ? previous.verification : w.verification
        return (
          <div key={r.turn}>
            <b>
              {i + 1} · {stageNames[r.stage]}
            </b>{' '}
            ·{' '}
            {verdict
              ? verdict === 'passed'
                ? '已核对通过'
                : '未通过'
              : r.state === 'done'
                ? '已运行'
                : r.state === 'running'
                  ? '执行中'
                  : r.state === 'interrupted'
                    ? '已中断'
                    : '未完成'}
            <small>
              {' '}
              {r.ended && r.started ? Math.ceil((r.ended - r.started) / 1000) + ' 秒 · ' : ''}
              {r.tokens == null
                ? '用量未上报'
                : r.tokens.toLocaleString() + ' tokens' + (r.partial ? '（部分）' : '')}
            </small>
            {previous && (
              <details>
                <summary>查看该轮记录</summary>
                <pre>
                  {[previous.result, previous.note, previous.reply].filter(Boolean).join('\n\n') ||
                    '无可用记录'}
                </pre>
              </details>
            )}
          </div>
        )
      })}
      {idle && !stage && (
        <div className="ops-controls">
          {w.state === 'done' && w.verification !== 'failed' && (
            <button className="btn primary" type="button" onClick={() => prepare('verify')}>
              {w.stage === 'verify' ? '再次验证' : '发起验证'}
            </button>
          )}
          <button className="btn" type="button" onClick={() => prepare('develop')}>
            继续修复
          </button>
        </div>
      )}
      {idle && stage && (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault()
            const text = String(new FormData(e.currentTarget).get('text') ?? '')
            void change('next', { stage, text })
          }}
        >
          <label>
            {stageNames[stage]}要求
            <textarea
              name="text"
              required
              maxLength={32000}
              defaultValue={
                stage === 'verify'
                  ? '请验证上一轮改动是否解决了原问题。请说明实际验证步骤、结果和未覆盖的风险，不修改代码，不提交或发布。'
                  : ''
              }
            />
          </label>
          <small>在原开发会话生成草稿，核对后再发送。上一轮已保存的记录将归档。</small>
          <div className="ops-controls">
            <button className="btn primary" disabled={busy}>
              转到开发草稿
            </button>
            <button type="button" className="link" onClick={() => prepare(undefined)}>
              取消
            </button>
          </div>
        </form>
      )}
    </section>
  )
}
