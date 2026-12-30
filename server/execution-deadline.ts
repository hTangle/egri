// The caller decides which events represent new work. Polling and retry signals never extend a turn.
export function executionDeadline(
  mode: 'interactive' | 'idleOnly' | 'assistant',
  expire: (reason: 'idle' | 'limit') => void,
  timing?: { idleMinutes: number },
) {
  // Only short, non-streaming assistant calls have a fixed request timeout.
  const fixed = mode === 'assistant'
  const idleMs = (mode === 'idleOnly' && timing ? timing.idleMinutes : 30) * 60_000
  let last = Date.now()
  let timer = setTimeout(fixed ? () => expire('limit') : check, fixed ? 120_000 : idleMs).unref()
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
    stop: () => clearTimeout(timer),
    remaining: () => (fixed ? undefined : { idleMs: remaining() }),
    progress: () => {
      last = Date.now()
    },
  }
}
