import { dateLocale, tr } from '../i18n.ts'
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
  get tokens() {
    return tr('总量')
  },
  get input() {
    return tr('输入')
  },
  get output() {
    return tr('输出')
  },
  get cached() {
    return tr('缓存读取')
  },
  get written() {
    return tr('缓存写入')
  },
}
export type Metric = keyof typeof metrics
export const dimensions: Record<UsageSplit, string> = {
  get model() {
    return tr('模型')
  },
  agent: 'Agent',
  get source() {
    return tr('入口')
  },
}
// Model IDs and plugin names are data, even when they match a dictionary entry.
export function seriesName(split: UsageSplit, name: string) {
  if (name === '未知' || split === 'source') return tr(name)
  if (split === 'agent' && (name === '个人助手' || name === '模型接口')) return tr(name)
  return name
}
export const scopes: Record<UsageScope, string> = {
  get all() {
    return tr('全部用量')
  },
  get dev() {
    return tr('开发会话')
  },
  get bots() {
    return tr('智能体')
  },
}
export const ranges = {
  get today() {
    return tr('今天')
  },
  get yesterday() {
    return tr('昨天')
  },
  get '7d'() {
    return tr('近 7 天')
  },
  get '30d'() {
    return tr('近 30 天')
  },
  get month() {
    return tr('本月')
  },
  get all() {
    return tr('全部')
  },
}
export const number = (n: number) => n.toLocaleString(dateLocale())
const abbreviated = new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 3 })
export const short = (n: number | null) => (n == null ? '—' : abbreviated.format(n))
export function value(t: TokenTotals | null, metric: Metric = 'tokens'): number | null {
  if (!t?.measured) return null
  if ((metric === 'cached' && !t.cacheSamples) || (metric === 'written' && !t.writeSamples)) return null
  return metric === 'tokens' ? t.input + t.output : t[metric]
}
export const hit = (t: TokenTotals) => (t.cacheInput ? t.cached / t.cacheInput : null)
export const percent = (n: number | null) => (n == null ? '—' : (n * 100).toFixed(2) + '%')
