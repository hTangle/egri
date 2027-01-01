import { dateLocale, tr } from './i18n.ts'
import { toolStatus as labels } from '../shared.ts'
import { approvalSummary } from '../shared.ts'
import { useEffect, useState } from 'react'
import { flushSync } from 'react-dom'
import {
  ChevronRight,
  CircleCheck,
  CircleDashed,
  CircleX,
  LoaderCircle,
  SquareTerminal,
  Search,
  Workflow,
} from 'lucide-react'
import type { RemoteMessage, RemoteSession, TurnUsage, ToolStep } from '../shared.ts'
import { CopyButton, time, useUI } from './ui.tsx'
import { errorMessage } from './remote.ts'
import './activity.css'

// Flatten only adjacent tools. Preserve the surrounding agent text and user turns.
export function activityRows(messages: RemoteMessage[], native: boolean) {
  const rows: (RemoteMessage | RemoteMessage[])[] = []
  for (const m of messages) {
    const previous = rows.at(-1)
    if (native && m.role === 'tool') {
      if (Array.isArray(previous) && !!m.step === !!previous[0].step) previous.push(m)
      else rows.push([m])
    } else rows.push(m)
  }
  return rows
}
function Block({ label, text }: { label: string; text: string }) {
  return (
    <div className="step-block">
      <div>
        {label}
        <CopyButton text={text} />
      </div>
      <pre dir="ltr">{text}</pre>
    </div>
  )
}
function preview(row: RemoteMessage) {
  return row.stepPreview ?? (row.step?.command || row.step?.input?.replace(/\s+/g, ' ').slice(0, 130))
}
function unsuccessful(m: RemoteMessage) {
  return ['failed', 'denied', 'interrupted'].includes(m.step!.status)
}
function elapsed(ms: number) {
  return ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(1) + tr(' 秒')
}
function Step({ row, session, keepOpen }: { row: RemoteMessage; session: string; keepOpen: () => void }) {
  const [expanded, toggle] = useState(false)
  const { remote } = useUI()
  const [detail, setDetail] = useState<ToolStep>()
  const [error, fail] = useState('')
  const [retry, reload] = useState(0)
  const deferred = row.stepPreview !== undefined
  const revision = row.step!.revision
  const loaded = detail && detail.revision >= revision
  const step = deferred && loaded ? detail : row.step!
  const api = remote.api
  useEffect(() => {
    if (!expanded || !deferred || loaded) return
    const ctrl = new AbortController()
    fail('')
    api
      .request<ToolStep>('stepDetail', { id: session, seq: row.seq }, ctrl.signal)
      .then((result) => {
        if (!ctrl.signal.aborted) setDetail(result)
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) fail(errorMessage(e))
      })
    return () => ctrl.abort()
  }, [expanded, deferred, loaded, api, session, row.seq, revision, retry])
  const { status, name, command, input, output, durationMs, approval } = step
  const Icon =
    status === 'running'
      ? LoaderCircle
      : status === 'completed'
        ? CircleCheck
        : status === 'unknown'
          ? CircleDashed
          : CircleX
  const summary = preview(row)
  const extra = command && input && input !== JSON.stringify({ command }, null, 2)
  return (
    <div className="execution-step" data-status={status}>
      <button
        className="step-line"
        aria-expanded={expanded}
        onClick={() => {
          if (!expanded) keepOpen()
          toggle(!expanded)
        }}
      >
        <ChevronRight size={14} />
        <Icon className={status === 'running' ? 'spin' : 'step-status'} size={14} />
        {step.child && <span className="step-child">{tr('子智能体')}</span>}
        <b>{name}</b>
        <code>{summary}</code>
        {durationMs != null && <small className="step-time">{elapsed(durationMs)}</small>}
        <span className="step-state">{step.nativeTimeout ? tr('原生工具超时') : labels[status]}</span>
      </button>
      {expanded &&
        (deferred && !loaded ? (
          error ? (
            <small role="alert">
              {error}{' '}
              <button className="link" onClick={() => reload(retry + 1)}>
                {tr('重试')}
              </button>
            </small>
          ) : (
            <small role="status">{tr('正在读取执行详情…')}</small>
          )
        ) : (
          <div className="step-info">
            <div className="step-meta">
              <span>{time(row.time)}</span>
              {approval && <span>{approval}</span>}
              {durationMs != null && <span>{elapsed(durationMs)}</span>}
              {step.exitCode != null && (
                <span>
                  {tr('退出码')} {step.exitCode}
                </span>
              )}
            </div>
            {step.audit?.scope && <small>{approvalSummary(step.audit.scope, tr)}</small>}
            {step.audit && (
              <details>
                <summary>
                  {tr('审批记录 ·')}{' '}
                  {
                    {
                      web: tr('工作台'),
                      'feishu-card': tr('飞书按钮'),
                      'feishu-command': tr('飞书指令'),
                      timeout: tr('自动超时'),
                      withdrawn: tr('已撤回'),
                      stopped: tr('已停止'),
                    }[step.audit.source]
                  }
                </summary>
                <small>
                  {tr('任务来自')}
                  {step.audit.origin === 'web' ? tr('工作台') : tr('飞书')} ·{' '}
                  {step.audit.source === 'timeout' ? tr('系统') : tr('本机所有者')} ·{' '}
                  {new Date(step.audit.at).toLocaleString(dateLocale(), { hour12: false })}
                </small>
                {step.audit.scope?.call && (
                  <Block
                    label={tr('调用标识摘要')}
                    text={
                      step.audit.scope.call +
                      (step.audit.scope.parent ? tr(' · 父调用 ') + step.audit.scope.parent : '')
                    }
                  />
                )}
                <Block label={tr('请求编号')} text={step.audit.request} />
                <Block label={tr('工具及参数摘要 · SHA-256')} text={step.audit.digest} />
              </details>
            )}
            {command && <Block label={tr('命令')} text={command} />}
            {input && !command && <Block label={tr('输入参数')} text={input} />}
            {extra && (
              <details>
                <summary>{tr('完整参数')}</summary>
                <Block label={tr('输入参数')} text={input} />
              </details>
            )}
            {output ? (
              <Block label={tr('执行结果')} text={output} />
            ) : (
              <small>
                {status === 'running'
                  ? tr('正在等待工具返回…')
                  : status === 'denied'
                    ? tr('此请求未获批准。')
                    : tr('CLI 未提供可显示的文本结果。')}
              </small>
            )}
          </div>
        ))}
    </div>
  )
}
type Trace = { messages: RemoteMessage[]; usage?: TurnUsage; latest: boolean }
export function ExecutionSteps({
  rows,
  session,
  onUsage,
}: {
  rows: RemoteMessage[]
  session: RemoteSession
  onUsage: (usage: TurnUsage) => void
}) {
  const { remote } = useUI()
  const [manual, toggle] = useState<boolean>()
  const [trace, setTrace] = useState<Trace>()
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState('')
  const [query, search] = useState('')
  const [issues, filter] = useState(false)
  const legacy = !rows[0].step
  const restore = legacy && session.agent === 'claude' && !!session.nativeId && !!rows[0].seq
  const list = legacy ? (trace?.messages ?? []) : rows
  const open = manual ?? (!legacy && list.length <= 2)
  async function read() {
    if (!restore || busy || trace) return
    setBusy(true)
    fail('')
    try {
      const result = await remote.api.request<Trace>('legacyTrace', { id: session.id, seq: rows[0].seq })
      setTrace(result)
      if (result.latest && result.usage) onUsage(result.usage)
    } catch (e) {
      fail(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  const running = list.findLast((m) => m.step?.status === 'running')
  const last = running ?? list.at(-1)
  const failed = list.filter(unsuccessful).length
  const term = query.trim().toLowerCase()
  const visible =
    !term && !issues
      ? list
      : list.filter(
          (row) =>
            (!issues || unsuccessful(row)) &&
            (!term || [row.step?.name, preview(row)].join(' ').toLowerCase().includes(term)),
        )
  const header = legacy && !trace ? (restore ? tr('查看原生执行步骤') : tr('旧版工具记录')) : tr('执行步骤')
  return (
    <div className="step-group" data-turn-id={rows[0].id} data-update-blocked={manual === true}>
      <button
        className="step-toggle"
        aria-expanded={open}
        onClick={(event) => {
          if (!open) {
            toggle(true)
            void read()
            return
          }
          // Keep the collapsed summary at the pinned header's position.
          const button = event.currentTarget
          const stream = button.closest('.stream')
          const top = button.getBoundingClientRect().top
          flushSync(() => toggle(false))
          if (stream) stream.scrollTop += button.getBoundingClientRect().top - top
        }}
      >
        <ChevronRight size={15} />
        <Workflow size={15} />
        {header}
        <span>
          {list.length || rows.length} {legacy && !trace ? tr('条摘要') : tr('步')}
        </span>
        {running && <LoaderCircle className="spin" size={14} />}
        {!!failed && (
          <span className="step-failed">
            {failed} {tr('步未成功')}
          </span>
        )}
        {open && <span className="step-collapse">{tr('收起')}</span>}
        {!open && last && (
          <small className="step-latest">
            {running ? tr('正在执行') : tr('最近')} · {last.step?.name} {preview(last)}
          </small>
        )}
      </button>
      {open && (
        <>
          {busy && <small role="status">{tr('正在核对本机原生会话…')}</small>}
          {error && (
            <small role="alert">
              {error}{' '}
              <button className="link" onClick={read}>
                {tr('重试')}
              </button>
            </small>
          )}
          {trace && <small>{tr('来自 Claude Code 原生记录。旧版审批缺少调用 ID，单独列在下方。')}</small>}
          {(list.length > 3 || failed > 0 || issues || term) && (
            <div className="step-tools">
              <label>
                <Search size={14} />
                <input
                  aria-label={tr('查找执行步骤')}
                  type="search"
                  placeholder={tr('查找工具或命令摘要')}
                  value={query}
                  onChange={(e) => search(e.target.value)}
                />
              </label>
              {(failed > 0 || issues) && (
                <button aria-pressed={issues} onClick={() => filter(!issues)}>
                  {tr('仅看未成功')}
                </button>
              )}
              <small aria-live="polite">
                {visible.length} / {list.length}
              </small>
            </div>
          )}
          {!!list.length && !visible.length && (
            <div className="step-none">
              {tr('没有匹配的步骤')}{' '}
              <button
                className="link"
                onClick={() => {
                  search('')
                  filter(false)
                }}
              >
                {tr('清除筛选')}
              </button>
            </div>
          )}
          {visible.map((row) => (
            <Step key={row.id} row={row} session={session.id} keepOpen={() => toggle(true)} />
          ))}
          {legacy && (
            <details open={!restore || !!error}>
              <summary>{tr('原工具与审批摘要')}</summary>
              {rows.map((m) => (
                <div className="tool-event" key={m.id}>
                  <SquareTerminal size={14} />
                  {m.text}
                </div>
              ))}
            </details>
          )}
        </>
      )}
    </div>
  )
}
