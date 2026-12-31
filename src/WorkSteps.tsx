import { dateLocale, tr } from './i18n.ts'
import { useState } from 'react'
import { useUI } from './ui.tsx'
import { stageNames, phaseLabels, type workProgress, type turnUsage } from '../server/work-progress.ts'
import type { Work } from '../server/work.ts'

type Meter = ReturnType<typeof turnUsage>
function Usage({ row }: { row: Meter }) {
  const { input, output, cached, tokens, partial } = row
  if (tokens == null) return <>{tr('用量未上报')}</>
  const hit =
    input && cached != null && cached <= input ? ((100 * cached) / input).toFixed(2) + '%' : undefined
  return (
    <>
      {tokens.toLocaleString(dateLocale())} tokens{partial ? tr('（部分）') : ''}
      {input != null && output != null && (
        <span style={{ display: 'block' }}>
          {tr('输入')} {input.toLocaleString(dateLocale())} {tr('· 输出')}{' '}
          {output.toLocaleString(dateLocale())}
          {hit && cached != null && (
            <>
              {' '}
              {tr('· 缓存命中')} {cached.toLocaleString(dateLocale())}
              {tr('（{0}）', hit)}
            </>
          )}
        </span>
      )}
    </>
  )
}

export type Progress = ReturnType<typeof workProgress> & {
  stage: 'develop' | 'verify'
  dispatchUsage?: Meter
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
    automatic?: boolean
    blocker?: string
    acceptance?: string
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
      return notify(tr('请先处理开发会话里的输入草稿'))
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
  const goal = [w.title, w.acceptance && tr('验收标准：') + w.acceptance].filter(Boolean).join('\n')
  const verification =
    tr(
      '请独立验证这项任务，先检查实际改动，再复现原问题并核对预期结果。只报告执行过的检查、结果和未覆盖风险，不能验证时请说明原因。不修改代码、不提交、不发布。\n\n',
    ) + goal
  const repair =
    tr('请先核对已完成的步骤和工作区，避免重复执行。仅修复仍未满足的要求，说明改动和验证方法。\n\n') +
    goal +
    (w.verification === 'failed' && w.note
      ? tr('\n\n上次验证未通过，以下是核对记录，仅作参考\n') + w.note
      : '')
  const current = w.closed
    ? 4
    : w.verification === 'passed'
      ? 3
      : w.stage === 'verify' || w.phase === 'verify'
        ? 2
        : 1
  const idle = !w.closed && !['queued', 'draft', 'running'].includes(w.state)
  return (
    <section className="stack work-steps">
      <ol className="work-track" aria-label={tr('任务阶段')}>
        {[tr('咨询'), tr('开发'), tr('验证'), tr('回复')].map((label, i) => (
          <li key={label} aria-current={current === i ? 'step' : undefined} data-past={current > i}>
            {label}
          </li>
        ))}
      </ol>
      <div className="between">
        <strong>
          {tr(phaseLabels[w.phase])}
          {w.paused && !w.closed ? tr(' · 跟踪已暂停') : ''}
        </strong>
        {!w.closed && (
          <button
            type="button"
            className="link"
            disabled={busy}
            onClick={() => change('watch', { paused: !w.paused })}
          >
            {w.paused ? tr('恢复跟踪') : tr('暂停跟踪')}
          </button>
        )}
      </div>
      {w.automatic && !w.closed && !w.blocker && (w.phase === 'running' || w.phase === 'pending') && (
        <small>{tr('助手正在跟进，验证通过后会自动回复原咨询。需要授权时会提醒你。')}</small>
      )}
      {w.blocker && (
        <div role="status" className="task-goal">
          {w.blocker}
        </div>
      )}
      <small>{w.paused && !w.closed ? tr('仅暂停跟踪，不影响执行或审批。') : tr(w.step)}</small>
      {w.dispatchUsage && (
        <div>
          <b>{tr('个人助手派发')}</b>{' '}
          <small>
            <Usage row={w.dispatchUsage} />
          </small>
        </div>
      )}
      {w.rounds.map((r, i) => {
        const previous = w.previous?.[i]
        const verdict = previous ? previous.verification : w.verification
        return (
          <div key={r.turn}>
            <b>
              {i + 1} ·{' '}
              {r.stage === 'develop' && w.automatic && verdict === 'passed'
                ? tr('开发及验证')
                : tr(stageNames[r.stage])}
            </b>{' '}
            ·{' '}
            {verdict
              ? verdict === 'passed'
                ? tr('已核对通过')
                : tr('未通过')
              : r.state === 'done'
                ? tr('已运行')
                : r.state === 'running'
                  ? tr('执行中')
                  : r.state === 'interrupted'
                    ? tr('已中断')
                    : tr('未完成')}
            <small>
              {' '}
              {r.ended && r.started ? Math.ceil((r.ended - r.started) / 1000) + tr(' 秒 · ') : ''}
              <Usage row={r} />
            </small>
            {previous && (
              <details>
                <summary>{tr('查看该轮记录')}</summary>
                <pre>
                  {[previous.result, previous.note, previous.reply].filter(Boolean).join('\n\n') ||
                    tr('无可用记录')}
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
              {w.stage === 'verify' ? tr('再次验证') : tr('发起验证')}
            </button>
          )}
          <button className="btn" type="button" onClick={() => prepare('develop')}>
            {tr('继续修复')}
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
            {tr(stageNames[stage])}
            {tr('要求')}
            <textarea
              name="text"
              required
              maxLength={32000}
              defaultValue={stage === 'verify' ? verification : repair}
            />
          </label>
          <small>{tr('仅在原开发会话生成草稿。请核对内容和权限再发送，上一轮已保存的记录将归档。')}</small>
          <div className="ops-controls">
            <button className="btn primary" disabled={busy}>
              {tr('转到开发草稿')}
            </button>
            <button type="button" className="link" onClick={() => prepare(undefined)}>
              {tr('取消')}
            </button>
          </div>
        </form>
      )}
    </section>
  )
}
