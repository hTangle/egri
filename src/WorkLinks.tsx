import { dateLocale, tr } from './i18n.ts'
import { PageState } from './PageState.tsx'
import { WorkSteps, type Progress } from './WorkSteps.tsx'
import { useState } from 'react'
import { usePanel } from './Operations.tsx'
import { useUI } from './ui.tsx'

type Link = Progress & {
  writer?: string
  acceptance?: string
  canReturn?: boolean
  automatic?: boolean
  blocker?: string
  returnedAt?: number
  backend: string
  id: string
  revision: string
  title: string
  origin: string
  targetTitle: string
  state: string
  created: number
  closed?: boolean
  target: string
  source?: string
  answer?: string
  turn?: string
  approvals: { result?: string; source?: string }[]
  note?: string
  reply?: string
  result?: string
}
const states: Record<string, string> = {
  get draft() {
    return tr('待本人提交')
  },
  get queued() {
    return tr('已排队')
  },
  get running() {
    return tr('开发中')
  },
  get done() {
    return tr('待核对结果')
  },
  get denied() {
    return tr('审批被拒绝')
  },
  get interrupted() {
    return tr('已中断')
  },
  get failed() {
    return tr('未完成')
  },
  get removed() {
    return tr('已移除')
  },
}
const approval: Record<string, string> = {
  get allowed() {
    return tr('允许')
  },
  get rejected() {
    return tr('拒绝')
  },
  get expired() {
    return tr('过期')
  },
  get closed() {
    return tr('失效')
  },
}
type Dispatch = {
  report?: string
  batch?: string
  completed?: number
  total?: number
  agent?: string
  waiting?: string[]
  after?: string[]
  prior?: string[]
  canRetry?: boolean
  canStop?: boolean
  hasAnswer: boolean
  id: string
  target: string
  title: string
  created: number
  state: string
  answer?: string
}
export function PrivateResults({ source, initial = '' }: { source: string; initial?: string }) {
  const { selectRemote, data, act } = useUI()
  const [changing, change] = useState(false)
  const [task, choose] = useState(initial)
  const { info, error, reload } = usePanel<{ items: Dispatch[] }>(
    'private-results?' +
      new URLSearchParams({ source, ...(task ? { task } : {}), revision: String(data.revision) }),
  )
  async function control(item: Dispatch, action: 'retry' | 'stop') {
    if (changing) return
    change(true)
    try {
      await act('private-results', { source, task: item.id, target: item.target, action })
      reload()
    } finally {
      change(false)
    }
  }
  const status = (r: Dispatch) =>
    r.waiting?.length && r.state === 'running'
      ? tr('等待 ') + r.waiting.join(tr('、')) + tr(' 完成')
      : r.state === 'done'
        ? r.hasAnswer
          ? tr('查看完整结果')
          : tr('查看开发会话')
        : r.state === 'running'
          ? tr('分析中')
          : (states[r.state] ?? tr('已结束'))
  const progress = (r: Dispatch) =>
    r.total ? (
      <span className="analysis-count">
        <progress max={r.total} value={r.completed} aria-label={tr('已结束分工')} /> {r.completed}/{r.total}{' '}
        {tr('项已结束')}
      </span>
    ) : null
  return (
    <section className="stack">
      <div className="between">
        <strong>{tr('本人飞书派发')}</strong>
        <button className="link" type="button" onClick={reload}>
          {tr('刷新')}
        </button>
      </div>
      {task && !initial && (
        <button type="button" className="link" onClick={() => choose('')}>
          {tr('全部派发')}
        </button>
      )}
      {error ? (
        <PageState kind="error" title={error} action={reload} />
      ) : !info ? (
        <PageState title={tr('正在读取派发…')} />
      ) : !info.items.length ? (
        <PageState kind="empty" title={tr('暂无可查看的派发')} />
      ) : (
        info.items.map((r) =>
          task ? (
            <div key={r.id} className="stack">
              <button className="link" type="button" onClick={() => selectRemote(r.target)}>
                {r.title} {tr('· 打开开发会话')}
              </button>
              {r.batch && (
                <>
                  {progress(r)}
                  <div className="between">
                    <strong>{status(r)}</strong>
                    {r.canStop && (
                      <button type="button" disabled={changing} onClick={() => control(r, 'stop')}>
                        {tr('取消这项分析')}
                      </button>
                    )}
                    {r.canRetry && (
                      <button type="button" disabled={changing} onClick={() => control(r, 'retry')}>
                        {tr('只重试这一项')}
                      </button>
                    )}
                  </div>
                  {r.after?.length ? (
                    <small>
                      {tr('复核')} {r.after.join(tr('、'))} {tr('的结论')}
                    </small>
                  ) : null}
                  {r.canRetry && <small>{tr('重新核对本组快照，单独计量。结果仅在工作台更新。')}</small>}
                  {r.prior?.map((s, i) => (
                    <button key={s} type="button" className="link" onClick={() => selectRemote(s)}>
                      {tr('查看第')} {i + 1} {tr('次尝试')}
                    </button>
                  ))}
                </>
              )}
              {r.batch &&
                (r.report ? (
                  <details open className="stack">
                    <summary>{tr('并行分析汇总')}</summary>
                    <pre
                      style={{
                        whiteSpace: 'pre-wrap',
                        overflowWrap: 'anywhere',
                        maxHeight: '36vh',
                        overflow: 'auto',
                      }}
                    >
                      {r.report}
                    </pre>
                  </details>
                ) : (
                  <small>{tr('分工完成且权限有效时可查看汇总。')}</small>
                ))}
              {r.batch && <strong>{tr('本项结果')}</strong>}
              {r.state === 'running' ? (
                <small>{tr('打开开发会话可查看实时输出和工具调用。')}</small>
              ) : r.answer ? (
                <pre
                  style={{
                    whiteSpace: 'pre-wrap',
                    overflowWrap: 'anywhere',
                    maxHeight: '45vh',
                    overflow: 'auto',
                  }}
                >
                  {r.answer}
                </pre>
              ) : (
                <small>{tr('暂无可安全展示的完整答复，请在开发会话核对。')}</small>
              )}
            </div>
          ) : (
            <button key={r.id} type="button" className="record-item" onClick={() => choose(r.id)}>
              <span className="grow" style={{ overflowWrap: 'anywhere', minWidth: 0 }}>
                {r.batch && r.id === r.batch && progress(r)}
                {r.title}
                <small>
                  {new Date(r.created).toLocaleString(dateLocale())} · {status(r)}
                </small>
              </span>
            </button>
          ),
        )
      )}
    </section>
  )
}
export function WorkLinks({
  source,
  initial = '',
  updated,
}: {
  source?: string
  initial?: string
  updated?: () => void
}) {
  const { act, select, selectRemote, notify, copy, data } = useUI()
  const [pending, filter] = useState(false)
  const [chosen, choose] = useState(initial)
  const [writing, write] = useState(false)
  const { info, error, reload } = usePanel<{ items: Link[] }>(
    'work?' +
      new URLSearchParams({
        ...(source ? { revision: String(data.revision) } : {}),
        ...(source ? { source } : {}),
        ...(chosen ? { id: chosen } : {}),
      }),
  )
  const w = info?.items[0]
  return (
    <>
      <div className="between">
        {initial ? (
          <small>{tr('任务交接 · 仅本人可见')}</small>
        ) : chosen ? (
          <button className="link" onClick={() => choose('')}>
            {tr('返回任务列表')}
          </button>
        ) : (
          <small>{tr('仅本人可见 · 最近转交的任务在前')}</small>
        )}
        {!chosen && (
          <button type="button" className="link" aria-pressed={pending} onClick={() => filter(!pending)}>
            {pending ? tr('全部交接') : tr('仅看待办')}
          </button>
        )}
        <button className="link" onClick={reload}>
          {tr('刷新')}
        </button>
      </div>
      {error ? (
        <PageState kind="error" title={error} action={reload} />
      ) : !info ? (
        <PageState title={tr('正在读取交接记录…')} />
      ) : !w ? (
        <PageState kind="empty" title={tr('暂无交接记录')} />
      ) : !chosen ? (
        pending && !info.items.some((r) => !r.closed && r.state !== 'removed') ? (
          <p>{tr('没有待回填的任务')}</p>
        ) : (
          info.items
            .filter((r) => !pending || (!r.closed && r.state !== 'removed'))
            .map((r) => (
              <button key={r.id} className="record-item" onClick={() => choose(r.id)}>
                <span className="grow">
                  <strong>{r.title}</strong>
                  <p>
                    {r.origin} → {r.targetTitle} · {new Date(r.created).toLocaleDateString(dateLocale())}
                  </p>
                </span>
                <span>{r.closed ? tr('已回填') : states[r.state]}</span>
              </button>
            ))
        )
      ) : (
        <div className="stack">
          <strong>
            {w.title} · {w.closed ? tr('已回填') : states[w.state]}
          </strong>
          <div className="ops-controls">
            {w.source && (
              <button className="link" onClick={() => select(w.source!)}>
                {tr('查看原咨询')}
                {w.answer ? ' #' + w.answer.slice(0, 8) : ''}
              </button>
            )}
            <button className="link" onClick={() => selectRemote(w.target)}>
              {tr('查看开发会话 ·')} {w.targetTitle}
            </button>
          </div>
          <WorkSteps
            key={w.revision}
            w={w}
            reload={() => {
              reload()
              updated?.()
            }}
          />
          {w.turn && (
            <small>
              {tr('轮次 #')}
              {w.turn.slice(0, 8)} ·{' '}
              {w.approvals.length
                ? tr('审批 ') +
                  w.approvals
                    .map(
                      (a) =>
                        (a.source?.startsWith('feishu')
                          ? tr('飞书')
                          : a.source === 'web'
                            ? tr('网页')
                            : '') + (a.result ? (approval[a.result] ?? tr('已关闭')) : tr('等待中')),
                    )
                    .join(tr('、'))
                : tr('没有人工审批')}
            </small>
          )}
          {w.result && (
            <details>
              <summary>{tr('查看本轮最后答复')}</summary>
              <pre>{w.result}</pre>
            </details>
          )}
          {w.automatic && w.returnedAt ? (
            <section className="task-goal">
              <strong>{tr('已自动验证并回复原咨询')}</strong>
              <p style={{ whiteSpace: 'pre-wrap' }}>{w.reply}</p>
              <button className="link" onClick={() => void copy(w.reply!)}>
                {tr('复制回复')}
              </button>
            </section>
          ) : (
            (!w.automatic || (w.state !== 'running' && !w.closed)) && (
              <form
                key={w.revision}
                className="stack"
                onSubmit={async (e) => {
                  e.preventDefault()
                  const f = new FormData(e.currentTarget)
                  const button = (e.nativeEvent as SubmitEvent).submitter?.getAttribute('name')
                  const returnReply = button === 'return'
                  const close = button === 'close' || returnReply
                  if (button === 'pass' || button === 'fail') {
                    if (!String(f.get('note') ?? '').trim()) return notify(tr('请先填写核对结果'))
                    if (
                      await act('work', {
                        op: 'verdict',
                        id: w.id,
                        revision: w.revision,
                        passed: button === 'pass',
                        note: f.get('note'),
                        reply: f.get('reply') || (button === 'pass' && w.canReturn ? f.get('note') : ''),
                      })
                    ) {
                      reload()
                      updated?.()
                    }
                    return
                  }
                  if (returnReply && !String(f.get('reply') ?? '').trim())
                    return notify(tr('请先填写要回传的回复'))
                  if (
                    close &&
                    !confirm(
                      returnReply
                        ? tr('确认将回复显示在本人原网页咨询，并将任务标为完成？不会发送到其他平台。')
                        : tr('确认已核对本轮结果，并将关联的待办标为完成？'),
                    )
                  )
                    return
                  if (
                    await act('work', {
                      op: 'save',
                      id: w.id,
                      revision: w.revision,
                      note: f.get('note'),
                      reply: f.get('reply'),
                      close,
                      returnReply,
                    })
                  ) {
                    updated?.()
                    notify(
                      returnReply
                        ? tr('回复已回传到原网页咨询')
                        : close
                          ? tr('已回填任务')
                          : tr('已保存到本机'),
                    )
                    reload()
                  }
                }}
              >
                <label>
                  {tr('核对结果')}
                  <textarea
                    name="note"
                    readOnly={!!w.returnedAt}
                    defaultValue={w.note}
                    maxLength={3000}
                    placeholder={tr('记录改动、验证结果或仍需跟进的事项')}
                  />
                </label>
                {!w.closed && w.stage === 'verify' && w.state === 'done' && (
                  <div className="ops-controls">
                    <button className="btn" name="pass">
                      {tr('确认验证通过')}
                    </button>
                    <button className="btn" name="fail">
                      {tr('验证未通过')}
                    </button>
                  </div>
                )}
                <label>
                  {tr('对外回复草稿')}
                  <textarea
                    name="reply"
                    readOnly={!!w.returnedAt}
                    defaultValue={w.reply}
                    maxLength={6000}
                    placeholder={tr('仅填写可以对外分享的信息')}
                  />
                </label>
                <small>
                  {w.returnedAt
                    ? tr('回复已回传，仅本人原网页咨询可见。')
                    : w.canReturn && w.verification === 'passed' && !w.closed
                      ? tr(
                          '空白回复已用核对结果预填，可编辑后回传。仅本人原网页咨询可见，不会外发或加入模型上下文。',
                        )
                      : tr('结果和草稿仅保存在本机交接记录，不会自动发送给模型。')}
                </small>
                <div className="ops-controls">
                  {w.writer && !w.returnedAt && (
                    <button
                      type="button"
                      className="btn"
                      disabled={writing}
                      onClick={async (e) => {
                        const form = e.currentTarget.form!
                        const note = String(new FormData(form).get('note') ?? '').trim()
                        const reply = form.elements.namedItem('reply') as HTMLTextAreaElement
                        const prev = reply.value
                        if (!note) return notify(tr('请先填写可对外分享的核对结果'))
                        if (
                          !confirm(
                            tr('仅将核对结果交给 ') +
                              w.writer +
                              tr(' 起草回复？将发起一次模型任务，替换当前回复草稿，不会直接发出。'),
                          )
                        )
                          return
                        write(true)
                        try {
                          const result = await act('work-reply', {
                            id: w.id,
                            revision: w.revision,
                            note,
                            writer: w.writer,
                            backend: w.backend,
                          })
                          if (result?.response && form.isConnected) {
                            if (
                              reply.value !== prev ||
                              String(new FormData(form).get('note')).trim() !== note
                            )
                              return notify(tr('内容已更新，已保留手动修改'))
                            reply.value = result.response
                            notify(tr('已起草，请核对后保存'))
                          }
                        } finally {
                          write(false)
                        }
                      }}
                    >
                      {writing ? tr('起草中…') : tr('用核对结果起草回复')}
                    </button>
                  )}
                  {!w.returnedAt && <button className="btn">{tr('保存草稿')}</button>}
                  {!w.closed && w.canReturn && w.state === 'done' && w.verification === 'passed' && (
                    <button name="return" className="btn primary">
                      {tr('回传原咨询并完成')}
                    </button>
                  )}
                  {w.state === 'done' &&
                    !w.closed &&
                    ((w.stage !== 'verify' && !w.previous?.some((r) => r.stage === 'verify')) ||
                      w.verification === 'passed') && (
                      <button
                        name="close"
                        className={w.canReturn && w.verification === 'passed' ? 'btn' : 'btn primary'}
                      >
                        {tr('回填并完成')}
                      </button>
                    )}
                  <button
                    type="button"
                    className="link"
                    onClick={(e) => {
                      const f = new FormData(e.currentTarget.form!)
                      const reply = String(f.get('reply') || '').trim()
                      if (reply) void copy(reply)
                      else notify(tr('请先填写回复草稿'))
                    }}
                  >
                    {tr('复制回复')}
                  </button>
                </div>
              </form>
            )
          )}
        </div>
      )}
    </>
  )
}
