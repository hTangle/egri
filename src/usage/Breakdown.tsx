import { dateLocale, tr } from '../i18n.ts'
import { useLayoutEffect, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, ChevronRight } from 'lucide-react'
import type { TokenReport, TokenTotals } from '../../usage-stats.ts'
import { dimensions, hit, metrics, number, percent, value, type Metric } from './metrics.ts'
import { Split, type SplitProps } from './Trends.tsx'

type Column = Metric | 'hit'
const columns: Column[] = ['tokens', 'input', 'output', 'cached', 'written', 'hit']
function get(t: TokenTotals, key: Column) {
  return key === 'hit' ? hit(t) : value(t, key)
}
export function Ranking({ info, split, changeSplit }: SplitProps) {
  const [key, sort] = useState<Column>('tokens')
  const [desc, descending] = useState(true)
  const rows = [...info.groups[split]].sort((a, b) => {
    const x = get(a.total, key),
      y = get(b.total, key)
    if (x === null || y === null) return Number(x === null) - Number(y === null)
    return desc ? y - x : x - y
  })
  return (
    <section className="u-panel">
      <div className="u-tools">
        <h3>
          {dimensions[split]} · {tr('用量明细')}
        </h3>
        <span className="u-flex" />
        <Split split={split} changeSplit={changeSplit} />
      </div>
      <div className="u-details">
        <table>
          <thead>
            <tr>
              <th>{dimensions[split]}</th>
              {columns.map((k) => (
                <th key={k} aria-sort={key !== k ? 'none' : desc ? 'descending' : 'ascending'}>
                  <button
                    onClick={() => {
                      descending(k !== key || !desc)
                      sort(k)
                    }}
                  >
                    {k === 'hit' ? tr('命中率') : metrics[k]}
                    {key === k && (desc ? <ArrowDown size={14} /> : <ArrowUp size={14} />)}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.name}>
                <th scope="row">{split === 'source' ? tr(r.name) : r.name}</th>
                {columns.map((c) => {
                  const n = get(r.total, c)
                  return <td key={c}>{n === null ? '—' : c === 'hit' ? percent(n) : number(n)}</td>
                })}
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length && <p className="u-empty">{tr('该时段没有调用记录')}</p>}
      </div>
    </section>
  )
}

export function Heatmap({ info, pick }: { info: TokenReport; pick: (day: string) => void }) {
  const scroll = useRef<HTMLDivElement>(null)
  const [active, set] = useState<number>()
  const days = info.calendar
  useLayoutEffect(() => {
    const el = scroll.current!
    el.scrollLeft = el.scrollWidth
  }, [])
  const max = Math.max(...days.map((d) => d.tokens ?? 0))
  const detail = (i: number) => {
    const d = days[i]
    return (
      d.day +
      ' · ' +
      (d.tokens == null ? tr('未报告') : number(d.tokens) + ' tokens') +
      (d.missing && d.tokens != null ? tr('（部分未报告）') : '')
    )
  }
  return (
    <section className="u-panel u-heat" aria-label={tr('用量热力图')}>
      <div className="u-tools">
        <h3>{tr('用量热力图')}</h3>
        <span className="u-sub">{tr('最近 53 周')}</span>
        <span className="u-flex" />
        <span className="u-sub">
          {active != null && days[active] ? detail(active) : tr('选择日期查看当天用量')}
          <ChevronRight size={14} />
        </span>
      </div>
      <div className="u-heat-scroll" ref={scroll}>
        <div className="u-heat-grid" onMouseLeave={() => set(undefined)} onBlur={() => set(undefined)}>
          {days.map((d, i) => {
            const week = Math.floor(i / 7) + 2
            const level = d.tokens
              ? Math.ceil(Math.pow(d.tokens / max, 0.4) * 5)
              : d.tokens == null
                ? -1
                : 0
            const parts = d.day.split('-')
            return (
              <button
                key={d.day}
                data-level={level}
                title={detail(i)}
                aria-label={detail(i)}
                style={{ gridColumn: week, gridRow: (i % 7) + 2 }}
                aria-pressed={d.day === info.start && info.start === info.end}
                onMouseEnter={() => set(i)}
                onFocus={() => set(i)}
                onClick={() => pick(d.day)}
              >
                {parts[2] === '01' && week < 54 && (
                  <span style={{ bottom: 'calc(' + ((i % 7) + 1) + '00% + ' + ((i % 7) * 4 + 6) + 'px)' }}>
                    {new Date(2024, Number(parts[1]) - 1, 1).toLocaleString(dateLocale(), {
                      month: 'short',
                    })}
                  </span>
                )}
              </button>
            )
          })}
          {[1, 3, 5, 7].map((s, i) => (
            <span key={s} style={{ gridColumn: 1, gridRow: 2 + i * 2 }}>
              {new Date(2024, 0, s).toLocaleString(dateLocale(), { weekday: 'short' })}
            </span>
          ))}
        </div>
      </div>
      <div className="u-scale">
        <span>{tr('少')}</span>
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <i data-level={i} key={i} />
        ))}
        <span>{tr('多')}</span>
      </div>
    </section>
  )
}
