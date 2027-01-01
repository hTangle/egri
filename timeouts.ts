// Workbench-wide operator settings. Existing operations retain their original grants.
export const minimumIdleMinutes = 30
// Zero inherits the native value. It is never sent as "disable timeout".
export const nativeDefaults = {
  claudeBashMinutes: 0,
  claudeBashMaxMinutes: 0,
  claudeStallMinutes: 0,
  codexPollMinutes: 0,
  codexMcpMinutes: 0,
  opencodeMcpMinutes: 0,
}
export type NativeTiming = typeof nativeDefaults
export type NativeKey = keyof NativeTiming
export const nativeKeys = Object.keys(nativeDefaults) as NativeKey[]
export const timeoutDefaults = {
  ...nativeDefaults,
  approvalMinutes: 2,
  dispatchMinutes: 2,
  codingIdleMinutes: minimumIdleMinutes,
  terminalIdleMinutes: 15,
  terminalMaxMinutes: 120,
  readGrantMinutes: 5,
  disconnectSeconds: 95,
  warmMinutes: 10,
  scheduleGraceMinutes: 30,
  teamIdleMinutes: minimumIdleMinutes,
  workerMaxMinutes: minimumIdleMinutes,
}
export type TimeoutSettings = typeof timeoutDefaults
export type TimeoutKey = keyof TimeoutSettings
export const timeoutKeys = Object.keys(timeoutDefaults) as TimeoutKey[]
export const timeoutBounds: Record<TimeoutKey, [number, number]> = {
  claudeBashMinutes: [0, 1440],
  claudeBashMaxMinutes: [0, 1440],
  claudeStallMinutes: [0, 1440],
  codexPollMinutes: [0, 1440],
  codexMcpMinutes: [0, 1440],
  opencodeMcpMinutes: [0, 1440],
  approvalMinutes: [1, 1440],
  dispatchMinutes: [1, 1440],
  codingIdleMinutes: [minimumIdleMinutes, 1440],
  terminalIdleMinutes: [1, 1440],
  terminalMaxMinutes: [0, 1440],
  readGrantMinutes: [1, 1440],
  // The browser sends a ping every 30 seconds and may throttle timers in a background tab.
  disconnectSeconds: [65, 600],
  warmMinutes: [0, 60],
  scheduleGraceMinutes: [1, 1440],
  teamIdleMinutes: [minimumIdleMinutes, 1440],
  workerMaxMinutes: [minimumIdleMinutes, 1440],
}
export function conflictingBash(t: NativeTiming) {
  return t.claudeBashMaxMinutes > 0 && t.claudeBashMinutes > t.claudeBashMaxMinutes
}

export function validTimeouts(input: unknown): input is TimeoutSettings {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false
  const values = input as TimeoutSettings
  return (
    Object.keys(values).length === timeoutKeys.length &&
    timeoutKeys.every((key) => {
      const [min, max] = timeoutBounds[key]
      return (
        Object.hasOwn(values, key) &&
        Number.isInteger(values[key]) &&
        values[key] >= min &&
        values[key] <= max
      )
    }) &&
    !conflictingBash(values)
  )
}

// Only allowlisted setting names and durations in milliseconds reach the owner.
export type NativeLimits = Record<'claude' | 'codex' | 'opencode', Record<string, number[]>>
