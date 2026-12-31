import { useSyncExternalStore } from 'react'
import { english } from './en.ts'

export type Language = 'auto' | 'zh' | 'en'
const key = 'egri.language.v1'
const listeners = new Set<() => void>()

export function resolveLanguage(choice: Language, preferred: string) {
  if (choice !== 'auto') return choice
  return /^zh(?:-|$)/i.test(preferred) ? 'zh' : 'en'
}

function read(): Language {
  try {
    const choice = window.localStorage.getItem(key)
    if (choice === 'zh' || choice === 'en') return choice
  } catch {
    // Storage is optional, including on shared preview pages.
  }
  return 'auto'
}

let preference = read()
function resolve() {
  return typeof window === 'undefined' ? 'zh' : resolveLanguage(preference, navigator.language)
}
let language = resolve()
export function dateLocale() {
  return language === 'zh' ? 'zh-CN' : 'en-US'
}

function apply() {
  language = resolve()
  document.documentElement.lang = dateLocale()
  for (const notify of listeners) notify()
}
export function initLanguage() {
  apply()
  function sync(event: StorageEvent) {
    if (event.key === key || event.key === null) {
      preference = read()
      apply()
    }
  }
  window.addEventListener('languagechange', apply)
  window.addEventListener('storage', sync)
  return () => {
    window.removeEventListener('languagechange', apply)
    window.removeEventListener('storage', sync)
  }
}

export function setLanguage(value: Language) {
  preference = value
  apply()
  try {
    if (value === 'auto') localStorage.removeItem(key)
    else localStorage.setItem(key, value)
    return true
  } catch {
    return false
  }
}
function subscribe(fn: () => void) {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}
export function useLanguage() {
  useSyncExternalStore(subscribe, () => preference + language)
  return preference
}

// Accept only presentation strings. Callers keep API values and content in their original form.
export function tr(source: string, value?: string | number) {
  let result = source
  if (language === 'en' && source) {
    const id = source.trim()
    if (Object.hasOwn(english, id)) result = source.replace(id, () => english[id])
  }
  return value === undefined ? result : result.replace('{0}', () => String(value))
}
