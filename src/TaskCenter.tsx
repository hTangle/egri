import { PageState } from './PageState.tsx'
import ToDevelopment from './ToDevelopment.tsx'
import { useState, useEffect } from 'react'
import {
  CircleCheck,
  CirclePause,
  CircleAlert,
  Layers,
  Activity,
  ArrowLeft,
  ArrowUpRight,
  CalendarClock,
  ClipboardList,
  CodeXml,
  Bot,
  MessageSquareText,
  RefreshCw,
  Search,
  Send,
} from 'lucide-react'
import { useUI } from './ui.tsx'
import { PrivateResults, WorkLinks } from './WorkLinks.tsx'
import { CallsPanel, Panel, usePanel } from './Operations.tsx'
import type { TaskRow } from '../server/task-center.ts'
import { phaseLabels } from '../server/work-progress.ts'
import { DeadlineStatus, NativeWork, phases } from './RunProgress.tsx'
import { useTaskEvents } from './task-events.ts'
import './task-center.css'

const types = {
  work: ['开发交接', ClipboardList],
  todo: ['咨询待办', MessageSquareText],
  dispatch: ['助手派发', Send],
  assistant: ['个人咨询', Bot],
  dev: ['开发会话', CodeXml],
  schedule: ['定时任务', CalendarClock],
} as const
const status = (r: TaskRow) =>
  r.phase === 'pending' || (r.pulse?.warning && !r.paused)
    ? '待处理'
    : r.paused || r.phase === 'paused'
      ? '已暂停'
      : r.phase === 'done'
        ? '已完成'
        : ['running', 'queued'].includes(r.phase)
          ? '执行中'
          : r.phase === 'planned'
            ? '已安排'
            : '待处理'
const filters = ['全部', '待处理', '执行中', '已安排', '已暂停', '已完成']
const priority = filters.slice(1)
const icons = [Layers, CircleAlert, Activity, CalendarClock, CirclePause, CircleCheck]
const keyOf = (r: TaskRow) => r.kind + '/' + r.id
const stamp = (at: number) =>
  new Date(at).toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
function TaskDetail({ r, reload }: { r: TaskRow; reload: () => void }) {
  const { select, selectRemote, open, act, go } = useUI()
  const [handoff, transfer] = useState(false)
  if (r.kind === 'dispatch' && r.source) return <PrivateResults initial={r.id} source={r.source} />
  const change = async (data: object) => {
    if (await act('task', { id: r.source, task: r.task, ...data })) reload()
  }
  return (
    <div className="stack">
      {r.pulse && !r.paused && (
        <section className="task-pulse" data-warning={!!r.pulse.warning} aria-label="执行现场">
          <strong>
            {r.pulse.warning
              ? '暂时没有新进展'
              : r.pulse.phase === 'starting'
                ? '任务运行中'
                : phases[r.pulse.phase]}
          </strong>
          <small>
            本轮已执行 {r.pulse.steps} 步
            {!!r.pulse.background && ' · 后台运行中 ' + r.pulse.background + ' 项'}
            {r.pulse.tokens != null ? ' · 已上报 ' + r.pulse.tokens.toLocaleString() + ' tokens' : ''}
            {!!r.pulse.retries && ' · 压缩重试 ' + r.pulse.retries + ' 次'}
          </small>
          <NativeWork progress={r.pulse} />
          {r.pulse.warning && r.pulse.remaining != null && <DeadlineStatus idleMs={r.pulse.remaining} />}
          {r.pulse.warning && r.target && (
            <button className="link" onClick={() => selectRemote(r.target!)}>
              查看执行现场 <ArrowUpRight size={14} />
            </button>
          )}
        </section>
      )}
      {r.recovery && (
        <section className="task-pulse" data-warning="true">
          <strong>{r.recovery.restart ? '服务重启时中断' : r.issue || '执行中断'} · 未自动重发</strong>
          <small>
            已完成 {r.recovery.completed} 步 · 失败 {r.recovery.failed} 步 · 结果未知 {r.recovery.uncertain}{' '}
            步
          </small>
          {!!(r.recovery.approvals + r.recovery.questions) && (
            <small>
              中断时有 {r.recovery.approvals} 个审批、{r.recovery.questions} 个问题待处理
            </small>
          )}
          <small>已经写入的变更可能保留，请先核对文件与执行记录。</small>
        </section>
      )}
      {r.acceptance && (
        <div className="task-goal">
          <strong>验收标准</strong> {r.acceptance}
        </div>
      )}
      {r.remembered !== undefined && (
        <div className="task-recall">
          <button className="link" onClick={() => change({ remembered: !r.remembered })}>
            {r.remembered ? '取消任务记忆' : '记住任务'}
          </button>
          <small>
            {r.remembered
              ? '同一助手在本人的其他网页咨询中可查任务进度。暂停跟踪会暂停召回。'
              : '记住后可跨网页咨询查询进度，只共享标题和状态。'}
          </small>
        </div>
      )}
      {r.kind === 'work' ? (
        <WorkLinks initial={r.id} updated={reload} />
      ) : (
        <>
          {handoff && (
            <ToDevelopment
              session={{ id: r.source!, codeVersion: r.epoch }}
              text={r.title + (r.acceptance ? '\n\n验收标准\n' + r.acceptance : '')}
              from="task"
              origin={r.task}
              dismiss={() => transfer(false)}
            />
          )}
          <small>
            {types[r.kind][0]} · {phaseLabels[r.phase]}
          </small>
          <h2>{r.title}</h2>
          <p>{r.step}</p>
          {r.next && <strong>下次执行 · {new Date(r.next).toLocaleString()}</strong>}
          {r.kind === 'dev' && (
            <div className="task-measure">
              <div>
                最近一轮用量
                <b>
                  {r.tokens == null
                    ? '未结算或未上报'
                    : r.tokens.toLocaleString() + ' tokens' + (r.partial ? '（部分）' : '')}
                </b>
              </div>
              <div>
                开始时间<b>{r.started ? stamp(r.started) : '—'}</b>
              </div>
              {r.ended && r.started && (
                <div>
                  用时<b>{Math.ceil((r.ended - r.started) / 1000)} 秒</b>
                </div>
              )}
            </div>
          )}
          {r.phase === 'blocked' && (
            <small>请检查已完成的操作和文件变更，确认后再继续。此处不会自动重试。</small>
          )}
          <div className="ops-controls">
            {r.target && (
              <button className="btn primary" onClick={() => selectRemote(r.target!)}>
                {r.phase === 'pending' ? '前往处理' : '查看开发会话'}
                <ArrowUpRight size={15} />
              </button>
            )}
            {r.kind === 'schedule' && (
              <button
                className="btn"
                onClick={() => open({ type: 'schedules', session: r.target ?? 'private:' + r.source })}
              >
                管理定时任务
              </button>
            )}
            {r.kind === 'todo' && r.phase !== 'done' && (
              <button className="btn primary" onClick={() => transfer(true)}>
                转到开发会话
              </button>
            )}
            {r.source && (
              <button className="btn" onClick={() => select(r.source!)}>
                查看原咨询
              </button>
            )}
            {r.kind === 'todo' && (
              <>
                {r.phase !== 'done' && (
                  <button className="link" onClick={() => change({ paused: !r.paused })}>
                    {r.paused ? '恢复跟踪' : '暂停跟踪'}
                  </button>
                )}
                <button className="link" onClick={() => change({ done: r.phase !== 'done' })}>
                  {r.phase === 'done' ? '重新打开' : '标记完成'}
                </button>
              </>
            )}
            {r.kind === 'dev' && (
              <button className="link" onClick={() => go('usage')}>
                查看用量统计
              </button>
            )}
          </div>
        </>
      )}
    </div>
  )
}

export default function TaskCenter({ initial }: { initial?: string }) {
  const { data, remote, open, go } = useUI()
  const { info, error, reload } = usePanel<{ items: TaskRow[] }>('tasks')
  useTaskEvents(reload)
  const [query, search] = useState('')
  const [kind, category] = useState('')
  const [filter, show] = useState('全部')
  const [chosen, choose] = useState('')
  useEffect(() => {
    if (initial) {
      search('')
      show('全部')
      category('')
      choose(initial.includes('/') ? initial : 'work/' + initial)
    }
  }, [initial])
  // Follow existing workspace signals. No timer or background model calls.
  const version = JSON.stringify(
    remote.index?.sessions.map((s) => [
      s.id,
      s.updated,
      s.pending,
      s.queuedCount,
      s.queuePaused,
      s.thinking,
    ]),
  )
  useEffect(() => {
    reload()
  }, [data.revision, version])
  const rows = (info?.items ?? []).filter(
    (r) =>
      (!kind || r.kind === kind) &&
      [r.title, r.agent, r.step].join(' ').toLowerCase().includes(query.trim().toLowerCase()),
  )
  const visible = rows
    .filter((r) => filter === '全部' || status(r) === filter)
    .sort(
      (a, b) =>
        Number(b.phase === 'pending') - Number(a.phase === 'pending') ||
        Number(!!b.pulse?.warning && !b.paused) - Number(!!a.pulse?.warning && !a.paused) ||
        priority.indexOf(status(a)) - priority.indexOf(status(b)),
    )
  function clearFilters() {
    choose('')
    search('')
    category('')
    show('全部')
  }
  const active = visible.find((r) => keyOf(r) === chosen)
  // Follow an open detail through an automatic phase change. Manual filters clear the selection.
  useEffect(() => {
    if (chosen && !active && filter !== '全部' && rows.some((r) => keyOf(r) === chosen)) show('全部')
  }, [chosen, active, filter, rows])
  const first = visible[0] && keyOf(visible[0])
  useEffect(() => {
    if (!chosen && first && window.matchMedia('(min-width: 821px)').matches) choose(first)
  }, [first, chosen])
  return (
    <main className={'task-center' + (active ? ' is-open' : '')}>
      <div className="task-shell">
        <header className="between">
          <div>
            <h1>任务中心</h1>
            <p>跟进咨询、开发和定时任务，优先处理需要你确认的事项。</p>
          </div>
          <div className="ops-controls">
            <button className="link" onClick={reload} aria-label="刷新任务">
              <RefreshCw size={16} />
            </button>
            <button className="btn" onClick={() => open({ type: 'schedules' })}>
              <CalendarClock size={16} />
              定时任务
            </button>
          </div>
        </header>
        <div className="task-tools">
          <nav aria-label="任务状态">
            {filters.map((f, i) => {
              const Icon = icons[i]
              return (
                <button
                  key={f}
                  aria-pressed={f === filter}
                  onClick={() => {
                    choose('')
                    show(f)
                  }}
                >
                  <Icon size={16} />
                  {f}
                  <span>{info ? rows.filter((r) => f === '全部' || status(r) === f).length : '—'}</span>
                </button>
              )
            })}
          </nav>
          <label>
            <Search size={15} />
            <input
              type="search"
              aria-label="搜索任务"
              placeholder="搜索任务或 Agent"
              value={query}
              onChange={(e) => {
                search(e.target.value)
                choose('')
              }}
            />
          </label>
          <select
            aria-label="任务来源"
            value={kind}
            onChange={(e) => {
              category(e.target.value)
              choose('')
            }}
          >
            <option value="">全部来源</option>
            {Object.entries(types).map(([k, [name]]) => (
              <option key={k} value={k}>
                {name}
              </option>
            ))}
          </select>
        </div>
        {!!data.groupPending && (
          <button className="link" onClick={() => go('channels')}>
            另有 {data.groupPending} 条群写入申请待审核 <ArrowUpRight size={14} />
          </button>
        )}
        <div className={'task-split' + (!visible.length ? ' no-results' : '')}>
          <section className="task-list" aria-label="任务列表">
            {error ? (
              <PageState kind="error" title="暂时无法读取任务" detail={error} action={reload} />
            ) : !info ? (
              <PageState title="正在读取任务…" />
            ) : !visible.length ? (
              query || kind || filter !== '全部' ? (
                <PageState kind="empty" title="没有符合条件的任务" action={clearFilters} label="清除筛选" />
              ) : (
                <PageState
                  kind="empty"
                  title="暂无任务"
                  detail="可在个人助手中说「帮我跟踪这个问题」"
                  action={() => go('chat')}
                  label="前往会话"
                />
              )
            ) : (
              visible.map((r) => {
                const [name, Icon] = types[r.kind]
                return (
                  <button
                    className="task-row"
                    key={keyOf(r)}
                    aria-pressed={keyOf(r) === chosen}
                    onClick={() => choose(keyOf(r))}
                  >
                    <Icon size={18} />
                    <span>
                      <small>
                        {name}
                        {r.remembered ? ' · 已记住' : ''}
                        {r.agent ? ' · ' + r.agent : ''} {r.at > 0 && ' · ' + stamp(r.at)}
                      </small>
                      <strong>{r.title}</strong>
                      <small>
                        {!!r.pulse?.background &&
                          '后台运行中 ' + r.pulse.background + ' 项' + (r.step ? ' · ' : '')}
                        {r.step}
                        {r.kind === 'work' && r.tokens != null
                          ? ' · ' + (r.partial ? '已上报 ' : '') + r.tokens.toLocaleString() + ' tokens'
                          : ''}
                      </small>
                    </span>
                    <em data-state={status(r)}>
                      {r.paused && r.phase !== 'pending'
                        ? '暂停跟踪'
                        : r.pulse?.warning
                          ? '需关注'
                          : phaseLabels[r.phase]}
                    </em>
                  </button>
                )
              })
            )}
          </section>
          <section className="task-detail ops" aria-label="任务详情">
            {active ? (
              <>
                <button className="link task-back" onClick={() => choose('')}>
                  <ArrowLeft size={15} />
                  返回任务列表
                </button>
                <TaskDetail key={keyOf(active) + '/' + active.phase} r={active} reload={reload} />
              </>
            ) : (
              visible.length > 0 && (
                <div className="task-blank">
                  <ClipboardList size={28} />
                  <b>选择任务查看详情</b>
                  <span>在这里跟进开发、验证和回复</span>
                </div>
              )
            )}
          </section>
        </div>
        <Panel title="调用记录与用量限制">
          <CallsPanel />
        </Panel>
      </div>
    </main>
  )
}
