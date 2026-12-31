import { dateLocale, tr } from './i18n.ts'
import { useEffect, useRef, useState } from 'react'
import { Database, Gauge, Layers3, X } from 'lucide-react'
import type { TurnUsage } from '../shared.ts'
const short = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })
const fmt = (v?: number) => (v == null ? '—' : v.toLocaleString(dateLocale()))
const pct = (a?: number, b?: number) => (a != null && b ? Math.round((a / b) * 100) : undefined)
const colors = ['#6475d8', '#8d78cf', '#51a2d1', '#d99d5b', '#64859c', '#be7ead', '#7d9662', '#139889']
export function UsageBar({ usage: u, live }: { usage: TurnUsage; live: boolean }) {
  const [open, toggle] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!open) return
    function close(e: Event) {
      if (!ref.current?.contains(e.target as Node)) toggle(false)
    }
    function escape(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        toggle(false)
        button.current?.focus()
      }
    }
    document.addEventListener('pointerdown', close)
    document.addEventListener('focusin', close)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', close)
      document.removeEventListener('focusin', close)
      document.removeEventListener('keydown', escape)
    }
  }, [open])
  const total = u.input != null && u.output != null ? u.input + u.output : undefined
  const speed = u.elapsedMs && u.output ? Math.round((u.output * 10000) / u.elapsedMs) / 10 : undefined
  const hit =
    u.cacheRead != null && u.input != null && u.cacheRead <= u.input ? pct(u.cacheRead, u.input) : undefined
  const used = pct(u.context, u.limit)
  const windowLabel = used != null ? used + '%' : u.context != null ? short.format(u.context) : '—'
  const cumulative = u.cumulative
  const breakdown = u.breakdown ?? []
  const sum = breakdown.reduce((n, v) => n + v.tokens, 0)
  const usage = Math.min(100, used ?? 0)
  return (
    <div className="usage-bar" ref={ref}>
      <button
        className="usage-summary"
        aria-expanded={open}
        aria-label={tr('查看 Token 用量与上下文')}
        title={tr('查看 Token 用量与上下文')}
        ref={button}
        onClick={() => toggle(!open)}
      >
        {total == null && u.context == null && <span>{tr('本轮未收到完整用量')}</span>}
        {speed != null && (
          <span>
            <Gauge size={14} />
            {speed} tok/s
          </span>
        )}
        {total != null && (
          <span>
            <Layers3 size={14} />
            {short.format(total)} tokens
          </span>
        )}
        {hit != null && (
          <span>
            <Database size={14} />
            {tr('缓存命中')} {hit}%
          </span>
        )}
        {u.context != null && (
          <span>
            <i
              style={{
                background:
                  'conic-gradient(' +
                  (usage >= 90 ? 'var(--warning)' : 'var(--brand)') +
                  ' ' +
                  usage +
                  '%, var(--border) 0)',
              }}
            />
            {tr('上下文')} {windowLabel}
          </span>
        )}
      </button>
      {open && (
        <section className="usage-panel" aria-label={tr('用量详情')}>
          <header>
            <b>
              {tr('上下文已用')} {used != null ? windowLabel : ''}
            </b>
            <span>
              {fmt(u.context)}
              {u.limit ? ' / ' + fmt(u.limit) : ''}
            </span>
            <button aria-label={tr('关闭用量详情')} onClick={() => toggle(false)}>
              <X size={15} />
            </button>
          </header>
          {used != null && (
            <div
              className="usage-track"
              role="meter"
              aria-label={tr('上下文已用')}
              aria-valuenow={usage}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              {sum ? (
                breakdown.map((v, i) => (
                  <i
                    key={i}
                    style={{ background: colors[i % colors.length], width: (usage * v.tokens) / sum + '%' }}
                  />
                ))
              ) : (
                <i style={{ background: 'var(--brand)', width: usage + '%' }} />
              )}
            </div>
          )}
          {breakdown.map((v, i) => (
            <div className="usage-row" key={i}>
              <i style={{ background: colors[i % colors.length] }} />
              {tr(v.label)}
              <span>≈ {fmt(v.tokens)}</span>
            </div>
          ))}
          {!!sum && <small>{tr('分类由 CLI 估算，各项之和可能与实际占用有差异。')}</small>}
          {u.nativeAutoCompact && (
            <div className="usage-row">
              {tr('Claude Code 自动压缩')}
              <span>
                {!u.nativeAutoCompact.enabled
                  ? tr('已关闭')
                  : u.nativeAutoCompact.threshold
                    ? fmt(u.nativeAutoCompact.threshold) + ' tokens'
                    : tr('已开启')}
              </span>
            </div>
          )}
          {!u.limit && <small>{tr('CLI 未提供上下文上限。')}</small>}
          <div className="usage-row usage-title">
            <b>{live ? tr('本轮已报告') : tr('最近一轮')} · Tokens</b>
            <span>{fmt(total)}</span>
          </div>
          <div className="usage-row">
            {tr('输入（含缓存）')}
            <span>{fmt(u.input)}</span>
          </div>
          <div className="usage-row">
            {tr('输出')}
            <span>{fmt(u.output)}</span>
          </div>
          <div className="usage-row">
            {tr('缓存读取')}
            {hit != null ? tr(' · 命中 ') + hit + '%' : ''}
            <span>{fmt(u.cacheRead)}</span>
          </div>
          {u.cacheWrite != null && (
            <div className="usage-row">
              {tr('缓存写入')}
              <span>{fmt(u.cacheWrite)}</span>
            </div>
          )}
          {speed != null && (
            <div className="usage-row">
              {tr('平均输出（含工具等待）')}
              <span>{speed} tok/s</span>
            </div>
          )}
          {cumulative && (
            <div className="usage-row usage-title">
              {tr('本会话已统计')} {cumulative.turns} {tr('轮')}
              <span>{fmt(cumulative.input + cumulative.output)} tokens</span>
            </div>
          )}
          <small>{tr('按主会话上报数据统计。缓存命中率为缓存读取占输入的比例。— 表示未上报。')}</small>
        </section>
      )}
    </div>
  )
}
