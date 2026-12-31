import { useSyncExternalStore } from 'react'
import { formatMessage } from '../shared.ts'
import {
  isLocale,
  locales,
  lookup,
  resolveLanguage,
  type Language,
  type LocaleId,
} from './locales/index.ts'

const key = 'egri.language.v1'
const listeners = new Set<() => void>()

export { resolveLanguage, type Language }

function read(): Language {
  try {
    const choice = window.localStorage.getItem(key)
    if (isLocale(choice)) return choice
  } catch {
    // Storage is optional, including on shared preview pages.
  }
  return 'auto'
}

let preference = read()
function resolve(): LocaleId {
  if (typeof window === 'undefined') return 'zh'
  return resolveLanguage(preference, [navigator.language, ...(navigator.languages ?? [])])
}
let language = resolve()
export function dateLocale() {
  return locales[language].tag
}

function apply() {
  language = resolve()
  document.documentElement.lang = dateLocale()
  // The service worker's offline page cannot load the application bundle.
  try {
    localStorage.setItem(
      'egri.offline.v1',
      JSON.stringify({
        lang: dateLocale(),
        message: tr('无法连接服务器，请在网络恢复后重试。'),
        retry: tr('重新连接'),
      }),
    )
  } catch {
    // The offline page has its own fallback when storage is unavailable.
  }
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

export function setLanguage(value: string) {
  if (value !== 'auto' && !isLocale(value)) return false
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
  useSyncExternalStore(subscribe, () => preference + ':' + language)
  return preference
}

// Accept only presentation strings. Callers keep API values and content in their original form.
export function tr(source: string, ...values: (string | number)[]) {
  return formatMessage(lookup(locales[language].messages, source), ...values)
}
