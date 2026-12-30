import { searchWindow, type EffectiveLimits, type Message } from '../shared.ts'
import { terms } from './history-terms.ts'
import { redactText } from './assistant-query.ts'
import { hideLocalPaths } from './assistant-paths.ts'

type Entry = { content: string; role: Message['role'] }
export type Lookup = (words: string, count: number, chars: number) => Entry[]

// Only rank already authorized rows. Use local term frequencies so that an
// uncommon service name or a ticket number outweighs repeated general words.
export function rankHistory(texts: string[], query: string) {
  const words = [...terms(query.slice(0, 700))].slice(0, 24)
  const hits = texts.map(() => ({ score: 0, position: 0, strongest: 0 }))
  if (!words.length) return hits
  const folded = texts.map((text) => text.toLowerCase())
  for (const word of words) {
    const at = folded.map((line) => line.lastIndexOf(word))
    const freq = at.filter((i) => i >= 0).length
    if (!freq) continue
    const weight = Math.log(1 + (texts.length - freq + 0.5) / (freq + 0.5)) * Math.min(word.length, 8)
    at.forEach((position, i) => {
      if (position < 0) return
      const hit = hits[i]
      hit.score += weight
      if (weight > hit.strongest) Object.assign(hit, { position, strongest: weight })
    })
  }
  return hits
}

// Select a window near the match rather than always chopping off the tail.
export function excerpt(text: string, budget: number, position = 0) {
  if (budget >= text.length) return text
  if (budget < 2) return budget > 0 ? '…' : ''
  const offset = Math.max(0, Math.min(text.length - budget + 1, position - Math.floor(budget / 3)))
  const end = offset + budget - (offset ? 1 : 0)
  const last = end >= text.length
  return (
    (offset ? '…' : '') +
    text.slice(offset, last ? end : end - 1).replace(/^[\udc00-\udfff]|[\ud800-\udbff]$/g, '') +
    (last ? '' : '…')
  )
}

export function consultationHistory(messages: Entry[], limits: EffectiveLimits, roots?: readonly string[]) {
  const question = messages.at(-1)
  const window = searchWindow(limits)
  const history = messages.slice(0, -1)
  const used = new Set<number>()
  let available = limits.historyChars
  const take = (query: string, maxRows: number, size: number, initial: boolean) => {
    const room = Math.min(maxRows, limits.historyMessages - 1 - used.size)
    let remaining = Math.min(size, available)
    if (!history.length || room <= 0 || remaining <= 0) return []
    const first = Math.max(0, history.length - window)
    const hits = rankHistory(
      history.map((m, i) => (i < first ? '' : m.content)),
      query,
    )
    const picks = new Set<number>()
    const add = (i: number) => {
      if (i >= 0 && i < history.length && !used.has(i) && picks.size < room) picks.add(i)
    }
    // Resolve follow-ups even when the current question uses only pronouns.
    if (initial) {
      const recent = window ? Math.min(4, room) : room
      for (let i = 1; i <= recent; i++) add(history.length - i)
    }
    if (window) {
      const ranked = hits
        .map((hit, i) => ({ ...hit, i }))
        .filter((hit) => hit.score > 0 && !used.has(hit.i))
        .sort((a, b) => b.score - a.score || b.i - a.i)
      for (const hit of ranked) {
        if (hit.score < ranked[0].score * 0.25) break
        add(hit.i)
        const partner = hit.i + (history[hit.i].role === 'user' ? 1 : -1)
        if (partner >= first && history[partner] && history[partner].role !== history[hit.i].role)
          add(partner)
      }
    }
    const rows: (Entry & { index: number })[] = []
    for (const index of picks) {
      if (!remaining) break
      const message = history[index]
      const safe = hideLocalPaths(redactText(message.content), roots)
      // Reserve space for the other selected evidence when recent logs are large.
      const count = picks.size - rows.length
      const reserve = window ? Math.min(1200, Math.floor(remaining / count)) : 0
      const content = excerpt(safe, remaining - (count - 1) * reserve, hits[index].position)
      if (!content) continue
      rows.push({ role: message.role, content, index })
      used.add(index)
      remaining -= content.length
      available -= content.length
    }
    return rows.sort((a, b) => a.index - b.index).map(({ role, content }) => ({ role, content }))
  }
  const initial = question ? take(question.content, limits.historyMessages, available, true) : []
  if (question) initial.push(question)
  const lookup: Lookup | undefined =
    window && available && history.length > used.size
      ? (words, count, chars) => take(words, count, chars, false)
      : undefined
  return { initial, lookup }
}
