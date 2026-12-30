// The caller decides which events represent new work. Polling and retry signals never extend a turn.
const halfHour = 30 * 60_000
const limits = {
  interactive: 2 * 60 * 60_000,
  assistant: 120_000,
  idleOnly: undefined,
}

export function executionDeadline(
  mode: keyof typeof limits,
  expire: (reason: 'idle' | 'limit') => void,
  timing?: { idleMinutes: number },
) {
  const started = Date.now()
  let last = started
  let idle: NodeJS.Timeout | undefined
  const duration = limits[mode]
  const idleMs = mode === 'idleOnly' && timing ? timing.idleMinutes * 60_000 : halfHour
  const tracksIdle = mode === 'interactive' || mode === 'idleOnly'
  const limit = duration === undefined ? undefined : setTimeout(() => end('limit'), duration).unref()
  function stop() {
    clearTimeout(limit)
    clearTimeout(idle)
  }
  function end(reason: 'idle' | 'limit') {
    stop()
    expire(reason)
  }
  // Check against the latest progress instead of allocating a timer per token.
  function check() {
    const remaining = idleMs - (Date.now() - last)
    if (remaining <= 0) return end('idle')
    idle = setTimeout(check, remaining).unref()
  }
  if (tracksIdle) idle = setTimeout(check, idleMs).unref()
  return {
    stop,
    remaining() {
      const now = Date.now()
      return {
        ...(duration === undefined ? {} : { limitMs: Math.max(0, duration - (now - started)) }),
        idleMs: tracksIdle ? Math.max(0, idleMs - (now - last)) : undefined,
      }
    },
    progress: () => {
      last = Date.now()
    },
  }
}
