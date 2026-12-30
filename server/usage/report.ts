import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { TokenTotals, TokenReport, TokenSeries } from '../../usage-stats.ts'
import { credential } from '../runtime/steps.ts'

export const tokenQuery = z.strictObject({
  scope: z.enum(['all', 'dev', 'bots']).default('all'),
  range: z
    .union([
      z.enum(['today', 'yesterday', '7d', '30d', 'month', 'all']),
      z.iso.date().refine((s) => s >= '1970-01-01'),
    ])
    .default('today'),
})

const blank = (): TokenTotals => ({
  calls: 0,
  measured: 0,
  input: 0,
  output: 0,
  cached: 0,
  written: 0,
  cacheInput: 0,
  cacheSamples: 0,
  writeSamples: 0,
})
const fields = Object.keys(blank()) as (keyof TokenTotals)[]
function merge(a: TokenTotals, b: TokenTotals) {
  for (const k of fields) a[k] += b[k]
}
const two = (n: number) => String(n).padStart(2, '0')
function dayKey(d: Date) {
  return d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate())
}
// Calendar math uses the same server-local midnight as the call budget.
function shift(d: Date, n: number) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n)
}
function safeLabel(s: string) {
  return s && /^[\p{L}\p{N}_.+\[\] @:/()-]{1,160}$/u.test(s) && !s.includes('://') && !credential.test(s)
    ? s
    : '未知'
}
function agentName(name: string) {
  if (name?.startsWith('acp:')) return safeLabel(name.slice(4)) + ' · ACP'
  switch (name) {
    case 'claude':
      return 'Claude Code'
    case 'codex':
      return 'Codex'
    case 'opencode':
      return 'OpenCode'
    case 'personal':
      return '个人助手'
    case 'model':
      return '模型接口'
    default:
      return safeLabel(name)
  }
}
function calendar(db: DatabaseSync, scope: string, now: Date) {
  const anchor = shift(now, -((now.getDay() + 6) % 7) - 52 * 7)
  const end = shift(now, 1)
  const rows = db
    .prepare(
      `SELECT date(started/1000,'unixepoch','localtime') day,sum(input+output) tokens,
    count(*)-count(input+output) missing FROM calls
    WHERE started>=? AND started<? ${scope} GROUP BY day`,
    )
    .all(+anchor, +end) as TokenReport['calendar']
  const byDay = new Map(rows.map((row) => [row.day, row]))
  const days: TokenReport['calendar'] = []
  for (let d = anchor; d < end; d = shift(d, 1)) {
    const day = dayKey(d)
    days.push(byDay.get(day) ?? { day, tokens: 0, missing: 0 })
  }
  return days
}

export function tokenReport(
  db: DatabaseSync,
  { scope, range }: z.infer<typeof tokenQuery>,
  now = new Date(),
): TokenReport {
  const today = dayKey(now)
  const condition = scope === 'all' ? '' : scope === 'dev' ? "AND scope='dev'" : "AND scope<>'dev'"
  let start = today,
    end = today
  if (range === 'all') {
    const first = db
      .prepare(`SELECT min(started) first FROM calls WHERE started>=0 AND started<=? ${condition}`)
      .get(+now)
    if (typeof first?.first === 'number') start = dayKey(new Date(first.first))
  } else if (range === '7d' || range === '30d') start = dayKey(shift(now, range === '7d' ? -6 : -29))
  else if (range === 'month') start = today.slice(0, 8) + '01'
  else if (range === 'yesterday') start = end = dayKey(shift(now, -1))
  else if (range !== 'today') start = end = range
  const hourly = start === end,
    monthly = !hourly && start < dayKey(shift(now, -92))
  const labels: string[] = []
  const from = new Date(start + 'T00:00:00')
  const until = shift(new Date(end + 'T00:00:00'), 1)
  if (hourly) for (let i = 0; i < 24; i++) labels.push(two(i) + ':00')
  else
    for (
      let d = from;
      d < until;
      d = monthly ? new Date(d.getFullYear(), d.getMonth() + 1, 1) : shift(d, 1)
    ) {
      labels.push(dayKey(d).slice(0, monthly ? 7 : 10))
    }
  const index = new Map(labels.map((s, i) => [s, i]))
  const period = hourly ? '%H:00' : monthly ? '%Y-%m' : '%Y-%m-%d'
  // All adapters normalize input to include cache reads and writes. Only pair
  // reported cache reads with their own input when computing a hit rate.
  const measured = 'input IS NOT NULL AND output IS NOT NULL'
  const cache = measured + ' AND cached BETWEEN 0 AND input'
  const writes = measured + ' AND written BETWEEN 0 AND input-coalesce(cached,0)'
  const rows = db
    .prepare(
      `SELECT strftime('${period}',started/1000,'unixepoch','localtime') bucket,
    model,agent,source,count(*) calls,count(input+output) measured,
    sum(CASE WHEN ${measured} THEN input ELSE 0 END) input,
    sum(CASE WHEN ${measured} THEN output ELSE 0 END) output,
    sum(CASE WHEN ${cache} THEN cached ELSE 0 END) cached,
    sum(CASE WHEN ${cache} THEN input ELSE 0 END) cacheInput,
    count(*) FILTER(WHERE ${cache}) cacheSamples,
    sum(CASE WHEN ${writes} THEN written ELSE 0 END) written,
    count(*) FILTER(WHERE ${writes}) writeSamples
    FROM calls WHERE started>=? AND started<? ${condition}
    GROUP BY bucket,model,agent,source`,
    )
    .iterate(+from, +until)
  const total = blank()
  const models = new Map<string, TokenSeries>(),
    agents = new Map<string, TokenSeries>(),
    sources = new Map<string, TokenSeries>()
  function add(map: Map<string, TokenSeries>, key: string, i: number, row: TokenTotals) {
    let group = map.get(key)
    if (!group) {
      group = { name: key, total: blank(), points: Array(labels.length).fill(null) }
      map.set(key, group)
    }
    merge((group.points[i] ??= blank()), row)
    merge(group.total, row)
  }
  for (const record of rows) {
    const row = record as TokenTotals & { bucket: string; model: string; agent: string; source: string }
    const i = index.get(row.bucket)
    if (i === undefined) continue
    merge(total, row)
    add(models, safeLabel(row.model), i, row)
    add(agents, agentName(row.agent), i, row)
    add(sources, safeLabel(row.source), i, row)
  }
  const ranked = (map: Map<string, TokenSeries>) =>
    [...map.values()].sort(
      (a, b) =>
        b.total.input + b.total.output - a.total.input - a.total.output || a.name.localeCompare(b.name),
    )
  return {
    scope,
    start,
    end,
    today,
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    labels,
    total,
    groups: { model: ranked(models), agent: ranked(agents), source: ranked(sources) },
    calendar: calendar(db, condition, now),
  }
}
