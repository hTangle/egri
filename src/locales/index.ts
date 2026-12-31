import { english } from './en.ts'

export type Messages = Readonly<Record<string, string>>

// Keys are BCP 47 language tags and stable preference IDs. The source language
// uses the UI strings directly. Incomplete catalogs fall back to English.
export const locales = {
  zh: { name: '简体中文', tag: 'zh-CN', messages: null },
  en: { name: 'English', tag: 'en-US', messages: english },
} as const satisfies Record<string, { name: string; tag: string; messages: Messages | null }>

export type LocaleId = keyof typeof locales
export type Language = 'auto' | LocaleId
export const fallback: LocaleId = 'en'

export function isLocale(value: string | null): value is LocaleId {
  return value !== null && Object.hasOwn(locales, value)
}

export function resolveLanguage(choice: Language, preferred: string | readonly string[]): LocaleId {
  if (choice !== 'auto') return choice
  for (const tag of typeof preferred === 'string' ? [preferred] : preferred) {
    let candidate: string
    try {
      candidate = new Intl.Locale(tag).baseName
    } catch {
      continue
    }
    // Prefer an exact regional or script variant before the base language.
    for (;;) {
      if (isLocale(candidate)) return candidate
      const last = candidate.lastIndexOf('-')
      if (last < 0) break
      candidate = candidate.slice(0, last)
    }
  }
  return fallback
}

export function lookup(messages: Messages | null, source: string) {
  if (!messages || !source) return source
  const id = source.trim()
  const translated = Object.hasOwn(messages, id)
    ? messages[id]
    : Object.hasOwn(english, id)
      ? english[id]
      : undefined
  return translated ? source.replace(id, () => translated) : source
}
