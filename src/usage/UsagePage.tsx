import { PageState } from '../PageState.tsx'
import { useRef, useState } from 'react'
import { CalendarDays, RefreshCw } from 'lucide-react'
import type { TokenReport, UsageScope, UsageSplit } from '../../usage-stats.ts'
import { usePanel } from '../Operations.tsx'
import { hit, number, percent, ranges, scopes, short, value } from './metrics.ts'
import { Trends } from './Trends.tsx'
import { Heatmap, Ranking } from './Breakdown.tsx'
import './usage.css'

function Summary({ info }: { info: TokenReport }) {
  const t = info.total
  const ratio = hit(t)
  const tokens = value(t)
  const cached = value(t, 'cached')
  const written = value(t, 'written')
  return (
    <section className="u-kpis" aria-label="Token 概览">
      <article>
        <h4>总 Token</h4>
        <strong>{short(tokens)}</strong>
        <p>{tokens == null ? '暂无用量数据' : number(tokens) + ' tokens'}</p>
      </article>
      <article>
        <h4>输入 Token</h4>
        <strong>{short(value(t, 'input'))}</strong>
        <p>{t.measured ? number(t.input) + ' · 含缓存' : '含缓存读取和写入'}</p>
      </article>
      <article>
        <h4>输出 Token</h4>
        <strong>{short(value(t, 'output'))}</strong>
        <p>{t.measured ? number(t.output) + ' tokens' : '暂无输出记录'}</p>
      </article>
      <article>
        <h4>缓存读取</h4>
        <strong title={cached == null ? undefined : number(cached)}>{short(cached)}</strong>
        <p title={written == null ? undefined : number(written)}>缓存写入 {short(written)}</p>
      </article>
      <article>
        <h4>缓存命中率</h4>
        <strong>{percent(ratio)}</strong>
        {ratio != null ? (
          <div className="u-progress">
            <i style={{ width: ratio * 100 + '%' }} />
          </div>
        ) : (
          <p>暂无可计算的缓存记录</p>
        )}
      </article>
    </section>
  )
}
export default function UsagePage() {
  const [scope, setScope] = useState<UsageScope>('all')
  const [range, setRange] = useState('today')
  const [split, setSplit] = useState<UsageSplit>('model')
  const scroll = useRef<HTMLDivElement>(null)
  const { info, error, reload } = usePanel<TokenReport>('usage?' + new URLSearchParams({ scope, range }))
  const daily = /^\d{4}-/.test(range)
  return (
    <main className="usage-page">
      <div className="scroll" ref={scroll}>
        <div className="u-wrap">
          <div className="u-header">
            <h2>Token 统计</h2>
            <div className="u-controls">
              <select
                aria-label="统计范围"
                value={scope}
                onChange={(e) => setScope(e.target.value as UsageScope)}
              >
                {Object.entries(scopes).map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                ))}
              </select>
              <div className="u-segment" role="group" aria-label="统计周期">
                {Object.entries(ranges).map(([key, label]) => (
                  <button key={key} aria-pressed={range === key} onClick={() => setRange(key)}>
                    {label}
                  </button>
                ))}
              </div>
              <label className={'u-day' + (daily ? ' chosen' : '')} title="选择日期">
                <CalendarDays size={16} />
                {daily && range}
                <input
                  type="date"
                  aria-label="选择日期"
                  min="1970-01-01"
                  max={info?.today}
                  value={daily ? range : ''}
                  onChange={(e) => {
                    if (e.target.value && e.target.validity.valid) setRange(e.target.value)
                  }}
                />
              </label>
              <button className="btn u-refresh" aria-label="刷新统计" title="刷新统计" onClick={reload}>
                <RefreshCw />
              </button>
            </div>
          </div>
          <div className="u-note">
            <span>
              仅统计工作台调用已上报的 Token，缓存已计入输入。
              {info && info.total.measured < info.total.calls && (
                <span className="u-missing">
                  {' '}
                  {number(info.total.calls - info.total.measured)} 次用量不完整，未计入。
                </span>
              )}
            </span>
            {info && (
              <span>
                {info.start}
                {info.end !== info.start && ' 至 ' + info.end} · {info.zone}
              </span>
            )}
          </div>
          {error ? (
            <PageState kind="error" title="暂时无法读取用量" detail={error} action={reload} />
          ) : !info ? (
            <PageState title="正在读取用量…" />
          ) : (
            <>
              <Summary info={info} />
              <Trends info={info} split={split} changeSplit={setSplit} />
              <Ranking info={info} split={split} changeSplit={setSplit} />
              <Heatmap
                info={info}
                pick={(day) => {
                  setRange(day)
                  scroll.current?.scrollTo({ top: 0 })
                }}
              />
              <details className="u-method">
                <summary>统计口径与数据覆盖</summary>
                <p>
                  按调用开始时间归档。已记录的用量包括失败或中断前已上报的部分，不含排队中、仅导入的历史或
                  工作台以外的用量。总量等于输入加输出，缓存读取和写入均属于输入。
                </p>
                <p>
                  本期有 {number(info.total.measured)} 次同时报告输入与输出，
                  {number(info.total.cacheSamples)} 次报告缓存读取，{number(info.total.writeSamples)}{' '}
                  次报告写入。命中率按有读取记录的缓存读取总量除以对应输入总量。没有计量数据时显示「—」。
                </p>
              </details>
            </>
          )}
        </div>
      </div>
    </main>
  )
}
