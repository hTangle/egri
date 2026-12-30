import { z } from 'zod'
import { Cron } from 'croner'
import type { Timing } from '../../shared.ts'
import { ensure, Problem } from '../hub.ts'

const clock = {
  zone: z.string().min(1).max(100),
  time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
}

export const timingSchema = z.discriminatedUnion('cadence', [
  z.strictObject({
    cadence: z.literal('cron'),
    zone: clock.zone,
    expression: z.string().trim().min(1).max(140),
    skipDates: z.array(z.iso.date()).max(120).optional(),
    extraTimes: z
      .array(
        z
          .string()
          .regex(/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d$/)
          .refine((x) => z.iso.date().safeParse(x.slice(0, 10)).success),
      )
      .max(120)
      .optional(),
    from: z.iso.date().optional(),
    until: z.iso.date().optional(),
  }),
  z.strictObject({ ...clock, cadence: z.literal('once'), date: z.iso.date() }),
  z.strictObject({ ...clock, cadence: z.literal('weekly'), weekday: z.int().min(0).max(6) }),
  z.strictObject({ ...clock, cadence: z.enum(['hourly', 'daily', 'weekdays']) }),
])
const hour = 3600000
const day = 24 * hour

// Do calendar arithmetic on wall-clock values, independent of the server's TZ.
function calendar(zone: string) {
  let formatter: Intl.DateTimeFormat
  try {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
  } catch {
    throw new Problem('无效的时区')
  }
  return (at: number) => {
    const p = Object.fromEntries(formatter.formatToParts(at).map((v) => [v.type, Number(v.value)]))
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute)
  }
}
export function localDate(now: number, zone: string, offset = 0) {
  return new Date(calendar(zone)(now) + offset * day).toISOString().slice(0, 10)
}

export function cronTime(t: Extract<Timing, { cadence: 'cron' }>, now: number) {
  const wall = calendar(t.zone)
  const fields = t.expression.trim().split(/\s+/)
  ensure(fields.length === 5 && fields.every((f) => /^[0-9a-z*,#/-]+$/i.test(f)), '请使用五段 Cron 表达式')
  ensure(
    fields[2] === '*' || fields[4] === '*',
    '日与周不能同时限制。每月第 2 个周一请用 * * 1#2 作为后三段，最后一个周五用 * * 5#L',
  )
  ensure(!t.from || !t.until || t.from <= t.until, '周期的开始日期不能晚于结束日期')
  if (t.from) {
    const start = Date.parse(t.from + 'T00:00:00Z')
    const guess = start + (start - wall(start))
    now = Math.max(now, guess + (start - wall(guess)) - 1)
  }
  const skip = new Set(t.skipDates)
  const extras = new Set(t.extraTimes)
  const inRange = (date: string) => (!t.from || date >= t.from) && (!t.until || date <= t.until)
  ensure([...skip].every(inRange), '跳过日期须在周期范围内')
  let first = Infinity
  for (const value of extras) {
    const [date, time] = value.split('T')
    ensure(inRange(date) && !skip.has(date), '额外执行时间超出日期范围或与跳过日期冲突')
    const instant = localInstant(Date.parse(date + 'T' + time + ':00Z'), wall)
    ensure(Number.isFinite(instant), '该时区不存在此额外执行时间')
    if (instant > now) first = Math.min(first, instant)
  }
  try {
    const job = new Cron(fields.join(' '), { timezone: t.zone, mode: '5-part' })
    // Skip whole excluded local days, even for a minutely expression.
    for (let i = 0; i <= skip.size; i++) {
      const at = job.nextRun(new Date(now))?.getTime()
      if (at === undefined || at <= now || at >= first) break
      const local = wall(at)
      const date = new Date(local).toISOString().slice(0, 10)
      if (!inRange(date)) break
      if (!skip.has(date)) return at
      let low = at,
        high = at + 2 * day
      while (high - low > 1) {
        const mid = Math.floor((low + high) / 2)
        if (Math.floor(wall(mid) / day) === Math.floor(local / day)) low = mid
        else high = mid
      }
      now = low
    }
    return Number.isFinite(first) ? first : undefined
  } catch {
    throw new Problem('周期格式无效，请检查五段 Cron 表达式')
  }
}
function localInstant(candidate: number, wall: (at: number) => number) {
  // Skip DST gaps and use the first occurrence at a repeated local time.
  return Math.min(
    ...[candidate - day, candidate + day]
      .map((at) => candidate - (wall(at) - at))
      .filter((at) => wall(at) === candidate),
  )
}
export function nextTime(t: Timing, now: number): number {
  const parsed = timingSchema.safeParse(t)
  ensure(parsed.success, '请检查日期、时间和重复方式')
  if (t.cadence === 'cron') {
    const next = cronTime(t, now)
    ensure(next, '周期内没有有效的未来时间')
    return next
  }
  const wall = calendar(t.zone)
  const current = wall(now)
  const [h, m] = t.time.split(':').map(Number)
  const step = t.cadence === 'hourly' ? hour : day
  let candidate =
    t.cadence === 'once'
      ? Date.parse(t.date + 'T' + t.time + ':00Z')
      : Math.floor(current / step) * step + (step === hour ? 0 : h * hour) + m * 60000
  for (let i = 0; i < 16; i++, candidate += step) {
    const weekday = new Date(candidate).getUTCDay()
    if (t.cadence === 'weekly' && weekday !== t.weekday) continue
    if (t.cadence === 'weekdays' && (weekday === 0 || weekday === 6)) continue
    if (t.cadence !== 'once' && candidate <= current) continue
    const first = localInstant(candidate, wall)
    if (Number.isFinite(first) && first > now) return first
    ensure(t.cadence !== 'once', '请选择未来的有效时间')
  }
  throw Error('无法计算下次执行时间')
}
