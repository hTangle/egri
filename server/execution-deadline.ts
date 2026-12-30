import { timeoutDefaults, type TimeoutSettings } from '../timeouts.ts'

// The caller decides which events represent new work. Polling and retry signals never extend a turn.
export function executionDeadline(
  mode: 'interactive' | 'idleOnly' | 'assistant',
  expire: (reason: 'idle' | 'limit') => void,
  timing?: { idleMinutes: number },
  settings: Pick<TimeoutSettings, 'codingIdleMinutes' | 'requestSeconds'> = timeoutDefaults,
) {
  // Only short, non-streaming assistant calls have a fixed request timeout.
  const fixed = mode === 'assistant'
  const minutes =
    mode === 'interactive'
      ? settings.codingIdleMinutes
      : (timing?.idleMinutes ?? timeoutDefaults.teamIdleMinutes)
  const idleMs = minutes * 60_000
  let paused = false
  let stopped = false
  let last = Date.now()
  let timer = setTimeout(
    fixed ? () => expire('limit') : check,
    fixed ? settings.requestSeconds * 1000 : idleMs,
  ).unref()
  function remaining() {
    return Math.max(0, idleMs - (Date.now() - last))
  }
  // Check against the latest progress instead of allocating a timer per token.
  function check() {
    const left = remaining()
    if (left === 0) return expire('idle')
    timer = setTimeout(check, left).unref()
  }
  return {
    stop() {
      stopped = true
      clearTimeout(timer)
    },
    remaining: () => (fixed || paused ? undefined : { idleMs: remaining() }),
    // A pending approval owns its own finite timer. Human wait time is not CLI inactivity.
    waitingForApproval(waiting: boolean) {
      if (stopped || fixed || paused === waiting) return
      paused = waiting
      clearTimeout(timer)
      if (!paused) {
        last = Date.now()
        timer = setTimeout(check, idleMs).unref()
      }
    },
    progress: () => {
      last = Date.now()
    },
  }
}
