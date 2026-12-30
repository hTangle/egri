import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import type { ReviewMetrics } from '../../shared.ts'
import { obj, str, type Output } from './protocol.ts'

// Only count records for this ephemeral session. Never import log text or add
// these counters to the ledger, which already includes the CLI's own totals.
export function reviewGateway(file: string, id: string, start: number, end: number) {
  if (!/^[a-f0-9-]{32,64}$/i.test(id)) return
  let fd: number | undefined
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const st = fstatSync(fd)
    if (!st.isFile() || st.uid !== process.getuid?.()) return
    const from = Math.max(0, st.size - 2 * 1024 * 1024)
    const buf = Buffer.alloc(st.size - from)
    const n = readSync(fd, buf, 0, buf.length, from)
    let requests = 0,
      errors = 0,
      ms = 0
    let tokens: number | undefined = 0,
      cached: number | undefined = 0,
      reasoning: number | undefined = 0
    const num = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined)
    const add = (v: number | undefined, ...values: unknown[]) =>
      v === undefined || values.some((x) => num(x) === undefined)
        ? undefined
        : v + (values as number[]).reduce((sum, a) => sum + a, 0)
    for (const line of buf.toString('utf8', 0, n).split('\n')) {
      if (!line.includes(id)) continue
      let row
      try {
        row = obj(JSON.parse(line))
      } catch {
        continue
      }
      const at = Date.parse(str(row.t))
      if (
        row.agent !== 'claude' ||
        row.native_session !== id ||
        !(at >= start && at <= end + 1000) ||
        !num(row.status)
      )
        continue
      requests++
      if (Number(row.status) >= 400) errors++
      ms += num(row.ms) ?? 0
      tokens = add(tokens, row.in, row.out, row.cache_read, row.cache_write)
      cached = add(cached, row.cache_read)
      reasoning = add(reasoning, row.reasoning)
    }
    if (requests) return { requests, errors, ms, tokens, cached, reasoning }
  } catch {
    // Optional local telemetry. A missing/rotated log cannot invalidate a review.
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function reviewMeter(out: Output, file?: string) {
  const started = Date.now()
  const stats: ReviewMetrics = { tools: 0, repeated: 0, toolMs: 0 }
  const pending = new Map<string, number>()
  const inputs = new Map<string, string>()
  let native = ''
  const progress = () => {
    stats.firstAgentMs ??= Date.now() - started
  }
  const output: Pick<Output, 'step' | 'delta' | 'finish' | 'native'> = {
    native(id) {
      native = id
    },
    delta(k, t) {
      if (t) progress()
      out.delta(k, t)
    },
    finish(k, t) {
      if (t) progress()
      out.finish(k, t)
    },
    step(id, patch) {
      progress()
      if (!pending.has(id)) {
        stats.tools++
        pending.set(id, Date.now())
      }
      // ACP often starts with an empty input, then supplies the actual tool parameters.
      if (patch.input && Object.keys(Object(patch.input)).length && patch.name) {
        inputs.set(
          id,
          createHash('sha256')
            .update(JSON.stringify([patch.name, patch.input]))
            .digest('hex'),
        )
      }
      const start = pending.get(id)!
      if (start >= 0 && patch.status && patch.status !== 'running') {
        stats.toolMs +=
          typeof patch.durationMs === 'number' && patch.durationMs >= 0
            ? patch.durationMs
            : Date.now() - start
        pending.set(id, -1)
      }
      out.step(id, patch)
    },
  }
  return {
    output,
    prepared() {
      stats.preparedMs = Date.now() - started
    },
    finish() {
      stats.repeated = inputs.size - new Set(inputs.values()).size
      if (file && native) stats.gateway = reviewGateway(file, native, started, Date.now())
      out.reviewMetrics?.(stats)
    },
  }
}
