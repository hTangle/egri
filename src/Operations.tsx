import { dateLocale, tr } from './i18n.ts'
import { PageState } from './PageState.tsx'
import { useState, useEffect, type ReactNode } from 'react'
import { useUI } from './ui.tsx'
import './operations.css'

export function usePanel<T>(url: string) {
  const [seq, bump] = useState(0)
  const [data, set] = useState<{ url: string; body: T }>()
  const [error, fail] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    fail('')
    fetch('/api/' + url, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) throw Error()
        const body = await res.json()
        if (!controller.signal.aborted) set({ url, body })
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          set(undefined)
          fail(tr('未能读取记录，请重试'))
        }
      })
    return () => controller.abort()
  }, [url, seq])
  return { info: data?.url === url ? data.body : undefined, error, reload: () => bump((n) => n + 1) }
}
export function Panel({ title, children }: { title: string; children: ReactNode }) {
  const [expanded, show] = useState(false)
  return (
    <section className="platform-records ops">
      <button className="records-head" aria-expanded={expanded} onClick={() => show(!expanded)}>
        {title}
        <span>{expanded ? tr('收起') : tr('展开')}</span>
      </button>
      {expanded && <div className="records-list stack">{children}</div>}
    </section>
  )
}
type Recovery = {
  log: { id: string; kind: string; detail: string; time: number }[]
  entries: { key: string; session: string; text: string; images: number; time: number }[]
  pending: { kind: string; part: number; failures: number; time: number }[]
}
const stamp = (t: number) =>
  new Date(t).toLocaleString(dateLocale(), {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
export function RecoveryPanel() {
  const { info, reload, error } = usePanel<Recovery>('recovery')
  const { act, notify } = useUI()
  async function decide(key: string, allow: boolean) {
    if (allow && !confirm(tr('按当前会话权限提交这条消息并回复到原私聊或话题？开发指令可能修改文件。')))
      return
    if (await act('recovery', { key, allow })) notify(allow ? tr('已交回原会话处理') : tr('已忽略'))
    reload()
  }
  return (
    <>
      <div className="between">
        <span>{tr('最近 24 小时 · 超过 10 分钟或含图片的补收消息需本人确认')}</span>
        <button className="link" onClick={reload}>
          {tr('刷新')}
        </button>
      </div>
      {error ? (
        <PageState kind="error" title={error} action={reload} />
      ) : !info ? (
        <PageState title={tr('正在读取记录…')} />
      ) : (
        <>
          {!info.entries.length && <PageState kind="empty" title={tr('没有待确认的消息')} />}
          {info.entries.map((e) => (
            <div key={e.key} className="ops-item">
              <small>
                {stamp(e.time)} · {e.session.length === 36 ? tr('编程话题') : tr('本人私聊')} #
                {e.session.slice(0, 8)} {e.images ? ' · ' + e.images + tr(' 张图片') : ''}
              </small>
              <p>{e.text}</p>
              <div className="ops-controls">
                <button className="btn" onClick={() => decide(e.key, false)}>
                  {tr('忽略')}
                </button>
                <button className="btn primary" onClick={() => decide(e.key, true)}>
                  {tr('确认处理')}
                </button>
              </div>
            </div>
          ))}
          {info.pending.map((p, i) => (
            <p key={i}>
              {tr('待投递 ·')} {stamp(p.time)} {tr('· 已确认')} {p.part} {tr('段 · 失败')} {p.failures}{' '}
              {tr('次')}
            </p>
          ))}
          {info.log.map((l) => (
            <div className="between" key={l.id}>
              <small>
                {stamp(l.time)} · {l.kind}
              </small>
              <span>{l.detail}</span>
            </div>
          ))}
        </>
      )}
    </>
  )
}

type Totals = {
  n: number
  input: number
  output: number
  cached: number
  measured: number
  priced: number
  usd: number
  running: number
  cacheReports: number
}
type Limits = { tokens: number; daily: number; burst: number; usd: number; paused: boolean }
type Data = {
  today: Totals
  month: Totals
  limits: Limits
  version: string
  models: string[]
  alerts: { scope: string; stamp: number; alert: string }[]
  rows: {
    id: string
    scope: string
    source: string
    job: string
    origin?: string
    session: string
    agent: string
    started: number
    ended?: number
    state: string
    model: string
    input?: number
    output?: number
    cached?: number
    usd?: number
    retry: number
    retries?: number
    reason?: string
  }[]
}
const money = (n?: number) => (n == null ? tr('费用未知') : '$' + Number(n.toPrecision(5)))
const states: Record<string, string> = {
  get done() {
    return tr('完成')
  },
  get interrupted() {
    return tr('已中断')
  },
  get failed() {
    return tr('失败')
  },
  get running() {
    return tr('运行中')
  },
  get denied() {
    return tr('已拒绝')
  },
}
function Summary({ period, t }: { period: string; t: Totals }) {
  return (
    <div className="ops-item">
      <strong>
        {period} · {t.n} {tr('次')} {t.running > 0 && ' · ' + t.running + tr(' 项运行中')}
      </strong>
      <p>
        {tr('输入')} {t.input.toLocaleString(dateLocale())} {tr('· 输出')}{' '}
        {t.output.toLocaleString(dateLocale())} Tokens{' '}
        {t.measured < t.n && '（' + (t.n - t.measured) + tr(' 次用量不完整）')}
      </p>
      <span>
        {tr('缓存命中')}{' '}
        {t.input && t.cacheReports === t.n ? Math.round((t.cached / t.input) * 100) + '%' : tr('未知')} ·{' '}
        {t.priced ? money(t.usd) : tr('费用未知')}{' '}
        {t.priced < t.n && '（' + (t.n - t.priced) + tr(' 次未计价）')}
      </span>
    </div>
  )
}
export function CallsPanel() {
  const { data, act, notify, selectRemote } = useUI()
  const [scope, setScope] = useState('*'),
    [source, setSource] = useState(''),
    [model, setModel] = useState(''),
    [session, setSession] = useState('')
  const { info, reload, error } = usePanel<Data>(
    'calls?' + new URLSearchParams({ scope, source, model, session }),
  )
  const names: Record<string, string> = {
    '*': tr('全部调用'),
    dev: tr('开发会话'),
    ...Object.fromEntries(data.bots.map((b) => [b.id, b.name])),
  }
  return (
    <>
      <div className="ops-controls">
        <select
          aria-label={tr('调用范围')}
          value={scope}
          onChange={(e) => {
            setScope(e.target.value)
            setSession('')
          }}
        >
          {Object.entries(names).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
        <select aria-label={tr('消息来源')} value={source} onChange={(e) => setSource(e.target.value)}>
          <option value="">{tr('全部入口')}</option>
          {[
            '网页开发',
            '定时任务',
            '网页咨询',
            '回复起草',
            '飞书私聊',
            '飞书话题',
            '群内提问',
            '群主动参与',
            '独立执行端',
          ].map((s) => (
            <option key={s} value={s}>
              {tr(s)}
            </option>
          ))}
        </select>
        <select aria-label={tr('调用模型')} value={model} onChange={(e) => setModel(e.target.value)}>
          <option value="">{tr('全部模型')}</option>
          {(info?.models ?? [model]).filter(Boolean).map((m) => (
            <option key={m}>{m}</option>
          ))}
        </select>
        {session && (
          <button className="link" onClick={() => setSession('')}>
            {tr('清除会话筛选 ×')}
          </button>
        )}
        <button className="link" onClick={reload}>
          {tr('刷新')}
        </button>
      </div>
      {error ? (
        <PageState kind="error" title={error} action={reload} />
      ) : !info ? (
        <PageState title={tr('正在读取记录…')} />
      ) : (
        <>
          {info.alerts.map((a) => (
            <p key={a.scope} role="status">
              {stamp(a.stamp)} · {names[a.scope]} · {a.alert}
            </p>
          ))}
          <div className="ops-summary">
            <Summary t={info.today} period={tr('今日')} />
            <Summary t={info.month} period={tr('本月')} />
          </div>
          <small>
            {tr(
              '从启用记录起统计工作台调用。费用采用 CLI 报告的美元估值，未报告的费用不计入。一次调用可能包含多个模型请求。',
            )}
          </small>
          <details key={info.version}>
            <summary>
              {tr('调用保护 ·')} {names[scope]}
              {info.limits.paused ? tr(' · 已暂停') : ''}
            </summary>
            <form
              className="stack"
              onSubmit={async (e) => {
                e.preventDefault()
                const f = new FormData(e.currentTarget)
                const limits = {
                  daily: Number(f.get('daily')),
                  tokens: Number(f.get('tokens')),
                  burst: Number(f.get('burst')),
                  usd: Number(f.get('usd')),
                  paused: f.has('paused'),
                }
                if (await act('calls', { op: 'limits', scope, limits, version: info.version }))
                  notify(tr('已更新调用保护'))
                reload()
              }}
            >
              <small>
                {tr(
                  '限制适用于所选范围，忽略入口、模型与会话筛选。0 为不限。金额和 Token 在单次结束后核对，超限或用量未知时阻止下一次，开启后同一范围串行使用。',
                )}
              </small>
              <div className="ops-summary">
                {(
                  [
                    ['daily', tr('每日次数')],
                    ['burst', tr('每分钟次数')],
                    ['tokens', tr('每日 Token')],
                    ['usd', tr('每日美元')],
                  ] as const
                ).map(([k, name]) => (
                  <label key={k}>
                    {name}
                    <input
                      name={k}
                      type="number"
                      required
                      min={0}
                      step={k === 'usd' ? 'any' : 1}
                      defaultValue={info.limits[k]}
                    />
                  </label>
                ))}
              </div>
              <label className="check">
                <input type="checkbox" name="paused" defaultChecked={info.limits.paused} />
                {tr('暂停新调用')}
              </label>
              <button className="btn">{tr('保存限制')}</button>
            </form>
          </details>
          {info.rows.map((r) => (
            <div className="ops-item" key={r.id}>
              <div className="between">
                <strong>
                  {tr(r.source)} · {names[r.scope] ?? tr('已移除')} · {r.model}
                </strong>
                {r.state === 'running' ? (
                  <button
                    className="btn"
                    onClick={async () => {
                      if (
                        confirm(
                          r.source === '群主动参与'
                            ? tr('停止此智能体的群参与任务？')
                            : tr('停止此次运行？已发生的文件改动不会自动撤销。'),
                        )
                      ) {
                        await act('calls', { op: 'stop', id: r.id })
                        reload()
                      }
                    }}
                  >
                    {tr('停止')}
                  </button>
                ) : (
                  <span>
                    {states[r.state]}{' '}
                    {
                      (
                        {
                          limited: tr('限流'),
                          connection: tr('连接异常'),
                          timeout: tr('超时'),
                          image: tr('图片读取失败'),
                        } as Record<string, string>
                      )[r.reason ?? '']
                    }
                  </span>
                )}
              </div>
              <p>
                {stamp(r.started)} · {r.agent} {tr('· 输入')} {r.input ?? '—'} {tr('/ 输出')}{' '}
                {r.output ?? '—'} {tr('· 读缓存')} {r.cached ?? '—'} · {money(r.usd)}
              </p>
              <small>
                {r.scope === 'dev' && r.session.length === 36 && (
                  <button className="link" onClick={() => selectRemote(r.session)}>
                    {tr('查看执行记录 ·')}{' '}
                  </button>
                )}
                {r.session && (
                  <button className="link" onClick={() => setSession(r.session)}>
                    {tr('会话 #')}
                    {r.session.slice(0, 8)}
                  </button>
                )}{' '}
                {tr('· 任务 #')}
                {r.job.slice(0, 8)} {r.origin && tr(' · 来信 #') + r.origin.slice(0, 8)}{' '}
                {r.retry > 0 && tr(' · 重启恢复 ') + r.retry}{' '}
                {!!r.retries && tr(' · CLI 重试 ') + r.retries}
              </small>
            </div>
          ))}
        </>
      )}
    </>
  )
}
