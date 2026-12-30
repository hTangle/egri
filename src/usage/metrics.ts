import type { TokenTotals, UsageSplit, UsageScope } from '../../usage-stats.ts'
export const palette = [
  '#058dab',
  '#0c9b77',
  '#dc822a',
  '#766bd4',
  '#ce5688',
  '#3582d1',
  '#81952d',
  '#967554',
]
export const metrics = {
  tokens: '总量',
  input: '输入',
  output: '输出',
  cached: '缓存读取',
  written: '缓存写入',
}
export type Metric = keyof typeof metrics
export const dimensions: Record<UsageSplit, string> = { model: '模型', agent: 'Agent', source: '入口' }
export const scopes: Record<UsageScope, string> = { all: '全部用量', dev: '开发会话', bots: '智能体' }
export const ranges = {
  today: '今天',
  yesterday: '昨天',
  '7d': '近 7 天',
  '30d': '近 30 天',
  month: '本月',
  all: '全部',
}
export const number = (n: number) => n.toLocaleString('en-US')
const abbreviated = new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 3 })
export const short = (n: number | null) => (n == null ? '—' : abbreviated.format(n))
export function value(t: TokenTotals | null, metric: Metric = 'tokens'): number | null {
  if (!t?.measured) return null
  if ((metric === 'cached' && !t.cacheSamples) || (metric === 'written' && !t.writeSamples)) return null
  return metric === 'tokens' ? t.input + t.output : t[metric]
}
export const hit = (t: TokenTotals) => (t.cacheInput ? t.cached / t.cacheInput : null)
export const percent = (n: number | null) => (n == null ? '—' : (n * 100).toFixed(2) + '%')
