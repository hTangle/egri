export type TokenTotals = {
  calls: number
  measured: number
  input: number
  output: number
  cached: number
  written: number
  cacheInput: number
  cacheSamples: number
  writeSamples: number
}
export type UsageScope = 'all' | 'dev' | 'bots'
export type UsageSplit = 'model' | 'agent' | 'source'
export type TokenSeries = { name: string; total: TokenTotals; points: (TokenTotals | null)[] }
export type TokenReport = {
  scope: UsageScope
  today: string
  zone: string
  start: string
  end: string
  labels: string[]
  total: TokenTotals
  groups: Record<UsageSplit, TokenSeries[]>
  calendar: { day: string; tokens: number | null; missing: number }[]
}
