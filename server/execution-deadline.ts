import { timeoutDefaults, type TimeoutSettings } from '../timeouts.ts'

// The caller decides which events represent new work. Polling and retry signals never extend a turn.
export function executionDeadline(
  mode: 'interactive' | 'idleOnly' | 'assistant',
  expire: (reason: 'idle' | 'limit') => void,
  timing?: { idleMinutes: number },
  settings: Pick<TimeoutSettings, 'codingIdleMinutes' | 'requestSeconds'> = timeoutDefaults,
  onWarning?: (warning?: { at: number; expires: number }) => void,
) {
  // Only short, non-streaming assistant calls have a fixed request timeout.
  const fixed = mode === 'assistant'
  const minutes =
    mode === 'interactive'
      ? settings.codingIdleMinutes
      : (timing?.idleMinutes ?? timeoutDefaults.teamIdleMinutes)
  const idleMs = minutes * 60_000
  // Use the same clock for warning and expiry, even if the operator changes settings.
  const lead = onWarning && !fixed ? Math.floor(idleMs / 3) : 0
  let warned = false
  function clearWarning() {
    if (!warned) return
    warned = false
    onWarning?.()
  }
  let paused = false
  let stopped = false
  let last = Date.now()
  let timer = setTimeout(
    fixed ? () => expire('limit') : check,
    fixed ? settings.requestSeconds * 1000 : idleMs - lead,
  ).unref()
  function remaining() {
    return Math.max(0, idleMs - (Date.now() - last))
  }
  // Check against the latest progress instead of allocating a timer per token.
  function check() {
    if (paused || stopped) return
    const left = remaining()
    if (left === 0) return expire('idle')
    if (left <= lead && !warned) {
      warned = true
      onWarning?.({ at: last + idleMs - lead, expires: last + idleMs })
    }
    timer = setTimeout(check, warned ? left : left - lead).unref()
  }
  return {
    stop() {
      stopped = true
      clearTimeout(timer)
    },
    remaining: () => (fixed || paused ? undefined : { idleMs: remaining() }),
    // Approval and native work have their own lifetimes. The caller combines
    // them so that ending one wait cannot release another.
    pauseIdle(waiting: boolean) {
      if (stopped || fixed || paused === waiting) return
      paused = waiting
      clearWarning()
      clearTimeout(timer)
      if (!paused) {
        last = Date.now()
        timer = setTimeout(check, idleMs - lead).unref()
      }
    },
    progress: () => {
      if (paused || stopped) return
      last = Date.now()
      clearWarning()
    },
  }
}
