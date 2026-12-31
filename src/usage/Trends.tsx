import { tr } from '../i18n.ts'
import { useEffect, useState } from 'react'
import { ChartColumn, ChartLine } from 'lucide-react'
import type { TokenReport, UsageSplit, TokenSeries } from '../../usage-stats.ts'
import { dimensions, metrics, number, palette, short, value, type Metric } from './metrics.ts'

export type SplitProps = { info: TokenReport; split: UsageSplit; changeSplit: (v: UsageSplit) => void }
export function Split({ split, changeSplit }: Pick<SplitProps, 'split' | 'changeSplit'>) {
  return (
    <div className="u-segment" role="group" aria-label={tr('拆分维度')}>
      {(Object.keys(dimensions) as UsageSplit[]).map((k) => (
        <button key={k} aria-pressed={split === k} onClick={() => changeSplit(k)}>
          {dimensions[k]}
        </button>
      ))}
    </div>
  )
}

type Trace = {
  label: string
  name: string
  color: string
  counts: (number | null)[]
  amount: number | null
  row: TokenSeries
}
function chartLimit(max: number) {
  if (!max) return 4
  const order = 10 ** Math.floor(Math.log10(max / 4))
  return 4 * Math.max(1, Math.ceil(max / 4 / order) * order)
}
function Plot({
  traces,
  labels,
  line,
  metric,
}: {
  traces: Trace[]
  labels: string[]
  line: boolean
  metric: Metric
}) {
  const [focus, highlight] = useState<number>()
  const n = labels.length
  const ticks = labels.map((label, i) => {
    let sum = 0,
      calls = 0,
      samples = 0
    for (const t of traces) {
      const p = t.row.points[i]
      if (!p) continue
      calls += p.calls
      samples += metric === 'cached' ? p.cacheSamples : metric === 'written' ? p.writeSamples : p.measured
      sum += t.counts[i] ?? 0
    }
    const detail =
      calls && !samples
        ? tr('未报告')
        : number(sum) + ' tokens' + (calls > samples ? tr('（部分未报告）') : '')
    return { sum, title: label + ' · ' + detail }
  })
  const top = chartLimit(
    line
      ? Math.max(0, ...traces.map((t) => Math.max(...t.counts.map((v) => v ?? 0))))
      : Math.max(...ticks.map((t) => t.sum)),
  )
  const x = (i: number) => (1000 * (i + 0.5)) / n
  const y = (v: number) => 200 - (200 * v) / top
  const w = 660 / n
  const withData = traces.some((t) => t.amount !== null)
  if (!withData)
    return (
      <div className="u-empty">
        {tr('该时段没有上报')}
        {metrics[metric]}
        {tr('数据')}
      </div>
    )
  return (
    <div className="u-plot">
      {[0, 1, 2, 3, 4].map((i) => (
        <div className="u-gridline" key={i} style={{ bottom: i * 25 + '%' }}>
          <span>{short((i * top) / 4)}</span>
        </div>
      ))}
      <svg viewBox="0 0 1000 200" preserveAspectRatio="none" aria-hidden="true">
        {line
          ? traces.map((t) => {
              // No calls is a real zero. A call without a measurement leaves a gap.
              const missing = (i: number) => t.row.points[i] && t.counts[i] == null
              const path = t.counts
                .map((v, i) => {
                  if (missing(i)) return ''
                  const start = i === 0 || missing(i - 1)
                  return (start ? 'M' : 'L') + x(i) + ' ' + y(v ?? 0) + (start ? 'h0' : '')
                })
                .join(' ')
              return (
                <path
                  key={t.name}
                  d={path}
                  stroke={t.color}
                  fill="none"
                  strokeWidth="2.25"
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  vectorEffect="non-scaling-stroke"
                />
              )
            })
          : ticks.map((_, i) => {
              let sum = 0
              return (
                <g key={i}>
                  {traces.map((t) => {
                    const v = t.counts[i]
                    if (!v) return null
                    const base = y(sum)
                    sum += v
                    return (
                      <rect
                        key={t.name}
                        x={x(i) - w / 2}
                        y={y(sum)}
                        width={w}
                        height={base - y(sum)}
                        fill={t.color}
                        rx={1.5}
                      />
                    )
                  })}
                </g>
              )
            })}
      </svg>
      <div className="u-hit" onMouseLeave={() => highlight(undefined)} onBlur={() => highlight(undefined)}>
        {labels.map((label, i) => {
          const text = label.length === 10 ? label.slice(5) : label
          return (
            <button
              key={label}
              aria-label={ticks[i].title}
              onFocus={() => highlight(i)}
              onMouseEnter={() => highlight(i)}
              onClick={() => highlight(i)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') highlight(undefined)
              }}
              className={focus === i ? 'hover' : ''}
            >
              {i % Math.ceil(n / 12) === 0 && (
                <span className={i % (2 * Math.ceil(n / 12)) === 0 ? '' : 'u-skip'}>{text}</span>
              )}
            </button>
          )
        })}
      </div>
      {focus != null && focus < n && (
        <div
          className="u-tip"
          style={{
            left: Math.min(100, Math.max(0, x(focus) / 10)) + '%',
            transform: 'translateX(-' + x(focus) / 10 + '%)',
          }}
        >
          <b>{ticks[focus].title}</b>
          {traces
            .filter((t) => t.counts[focus] != null)
            .sort((a, b) => b.counts[focus]! - a.counts[focus]!)
            .slice(0, 8)
            .map((t) => (
              <div key={t.name}>
                <i style={{ background: t.color }} />
                <span>{t.label}</span>
                <strong>{number(t.counts[focus]!)}</strong>
              </div>
            ))}
        </div>
      )}
    </div>
  )
}

export function Trends({ info, split, changeSplit }: SplitProps) {
  const [metric, setMetric] = useState<Metric>('tokens')
  const [line, mode] = useState(false)
  const [only, select] = useState<string>()
  useEffect(() => select(undefined), [split])
  const traces = info.groups[split]
    .map((row, i) => ({
      name: row.name,
      label: split === 'source' ? tr(row.name) : row.name,
      color: palette[i % palette.length],
      amount: value(row.total, metric),
      counts: row.points.map((t) => value(t, metric)),
      row,
    }))
    .sort((a, b) => (b.amount ?? -1) - (a.amount ?? -1))
  const total = value(info.total, metric)
  const active = traces.find((t) => t.name === only)
  return (
    <section className="u-panel u-trends" aria-label={tr('Token 趋势')}>
      <div className="u-tools">
        <div className="u-segment" role="group" aria-label={tr('Token 类型')}>
          {(Object.keys(metrics) as Metric[]).map((k) => (
            <button key={k} aria-pressed={metric === k} onClick={() => setMetric(k)}>
              {metrics[k]}
            </button>
          ))}
        </div>
        <div className="u-segment" role="group" aria-label={tr('图表样式')}>
          <button
            aria-label={tr('柱状图')}
            title={tr('柱状图')}
            aria-pressed={!line}
            onClick={() => mode(false)}
          >
            <ChartColumn size={16} />
          </button>
          <button
            aria-label={tr('折线图')}
            title={tr('折线图')}
            aria-pressed={line}
            onClick={() => mode(true)}
          >
            <ChartLine size={16} />
          </button>
        </div>
        <span className="u-flex" />
        <span className="u-sub">{tr('按维度拆分')}</span>
        <Split
          split={split}
          changeSplit={(v) => {
            select(undefined)
            changeSplit(v)
          }}
        />
      </div>
      <div className="u-charts">
        <Plot traces={active ? [active] : traces} line={line} labels={info.labels} metric={metric} />
        <div className="u-legend">
          {traces.map((t) => {
            const share = t.amount != null && total ? t.amount / total : undefined
            return (
              <button
                key={t.name}
                aria-pressed={active === t}
                title={active === t ? tr('显示全部') : tr('只看 ') + t.label}
                onClick={() => select(active === t ? undefined : t.name)}
              >
                <div>
                  <i style={{ background: t.color }} />
                  <b>{t.label}</b>
                  <strong title={t.amount == null ? undefined : number(t.amount)}>{short(t.amount)}</strong>
                </div>
                <div className="u-progress">
                  <i style={{ background: t.color, width: (share ?? 0) * 100 + '%' }} />
                </div>
                <small>
                  {tr('输入')} {short(value(t.row.total, 'input'))} {tr('· 输出')}{' '}
                  {short(value(t.row.total, 'output'))}
                  {share != null && ' · ' + (share * 100).toFixed(1) + '%'}
                </small>
              </button>
            )
          })}
        </div>
      </div>
    </section>
  )
}
