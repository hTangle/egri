import { useState } from 'react'
import type { Preferences } from './sessions.ts'
function load(key: string): Preferences {
  const strings = (items: unknown) =>
    Array.isArray(items) ? items.filter((x): x is string => typeof x === 'string') : []
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? '{}')
    return {
      pins: [...new Set(strings(raw.pins))],
      projectOrder: [...new Set(strings(raw.projectOrder))],
      collapsed: strings(raw.collapsed),
      layout: raw.layout === 'recent' ? 'recent' : 'projects',
    }
  } catch {
    return { pins: [], collapsed: [], layout: 'projects' }
  }
}
export function usePreferences(key: string) {
  const [prefs, set] = useState(() => load(key))
  function save(patch: Partial<Preferences>) {
    const next = { ...prefs, ...patch }
    set(next)
    try {
      localStorage.setItem(key, JSON.stringify(next))
    } catch {
      // In private browsing the current tab can still use its own preferences.
    }
  }
  function toggle(kind: 'pins' | 'collapsed', item: string) {
    const list = prefs[kind]
    save({ [kind]: list.includes(item) ? list.filter((x) => x !== item) : [item, ...list] })
  }
  return { prefs, save, toggle }
}
