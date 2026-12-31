import { tr } from './i18n.ts'
import { useSyncExternalStore } from 'react'

export const modes = {
  get light() {
    return tr('浅色')
  },
  get dark() {
    return tr('深色')
  },
  get system() {
    return tr('跟随系统')
  },
}
export const accents = {
  get jade() {
    return tr('松石绿')
  },
  get ocean() {
    return tr('海洋蓝')
  },
  get iris() {
    return tr('鸢尾紫')
  },
  get amber() {
    return tr('琥珀橙')
  },
}
export const sizes = {
  get small() {
    return tr('小号')
  },
  get regular() {
    return tr('标准')
  },
  get large() {
    return tr('大号')
  },
}
export const spacing = {
  get compact() {
    return tr('紧凑')
  },
  get relaxed() {
    return tr('舒展')
  },
}
export type Appearance = {
  mode: keyof typeof modes
  accent: keyof typeof accents
  size: keyof typeof sizes
  spacing: keyof typeof spacing
}
export const defaults: Appearance = { mode: 'light', accent: 'jade', size: 'regular', spacing: 'relaxed' }
const key = 'egri.appearance.v1'
const dark = window.matchMedia('(prefers-color-scheme: dark)')
const listeners = new Set<() => void>()
function read(): Appearance {
  try {
    const x = JSON.parse(localStorage.getItem(key) || '{}')
    if (!x || typeof x !== 'object') return defaults
    return {
      mode: typeof x.mode === 'string' && Object.hasOwn(modes, x.mode) ? x.mode : defaults.mode,
      accent: typeof x.accent === 'string' && Object.hasOwn(accents, x.accent) ? x.accent : defaults.accent,
      size: typeof x.size === 'string' && Object.hasOwn(sizes, x.size) ? x.size : defaults.size,
      spacing:
        typeof x.spacing === 'string' && Object.hasOwn(spacing, x.spacing) ? x.spacing : defaults.spacing,
    }
  } catch {
    return defaults
  }
}
let current = read()
function apply() {
  const { mode, accent, size, spacing } = current
  const theme = mode === 'system' ? (dark.matches ? 'dark' : 'light') : mode
  Object.assign(document.documentElement.dataset, { theme, accent, size, spacing })
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute('content', theme === 'dark' ? '#101a24' : '#132733')
  for (const notify of listeners) notify()
}
function sync(e: StorageEvent) {
  if (e.key === key || e.key === null) {
    current = read()
    apply()
  }
}
export function initAppearance() {
  apply()
  dark.addEventListener('change', apply)
  window.addEventListener('storage', sync)
  return () => {
    dark.removeEventListener('change', apply)
    window.removeEventListener('storage', sync)
  }
}
function subscribe(fn: () => void) {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}
export function useAppearance() {
  return useSyncExternalStore(subscribe, () => current)
}
export function changeAppearance(patch: Partial<Appearance>) {
  current = { ...current, ...patch }
  apply()
  try {
    localStorage.setItem(key, JSON.stringify(current))
    return true
  } catch {
    return false
  }
}
