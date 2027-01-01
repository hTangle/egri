import { credential } from './steps.ts'

// Display only. Never use a rewritten string for authorization, tool input or memory.
export const hiddenContent = '〔敏感内容已隐藏〕'
const pem = /-----BEGIN ([\w ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/gi
const bearer = /^(?:bearer|basic)\s+(\S+)/i
const quoted = /^(?:"([^"\\\r\n]*)"|'([^'\\\r\n]*)'|\x60([^\x60\r\n]*)\x60)/
const bare = /^[^\s\x60"'\\,;，。；、）)\]}|&]+/
const lineBreak = /\r?\n/
const limit = 128
const protectedText = (text: string) =>
  credential.test(text) ||
  credential.test(text.normalize('NFKC').replace(/[\u200b-\u200f\ufeff\x60*]/gu, ''))

// Inspect the complete message before splitting, clipping or queuing it. In
// diagnostic reports the same value often appears without a label elsewhere.
export function redactChat(text: string, hideLabels = false) {
  if (!protectedText(text)) return text
  const values = new Set<string>()
  const remember = (value: string) => {
    if (!value || values.size > limit || /^\*+$/.test(value)) return
    values.add(value)
    const plain = value.replace(/^\*{1,3}|\*{1,3}$/g, '')
    if (plain) values.add(plain)
    if (plain.endsWith('.') && plain.length > 4) values.add(plain.slice(0, -1))
  }
  const input = text.replace(pem, (block) => {
    for (const line of block.split(lineBreak).slice(1)) {
      if (!line.startsWith('-----END')) remember(line.trim())
    }
    return hiddenContent
  })
  // Include Markdown-wrapped field names and full-width colons without
  // normalizing a password or changing the bytes of the surrounding text.
  const wrapped =
    /(?:api[_-]?key|password|passwd|secret|token|authorization|cookie|private[_-]?key|credential)["']?[*\x60]{0,3}[ \t]*[:=：＝]/
  const scan = new RegExp(credential.source + '|' + wrapped.source, 'gi')
  let body = ''
  let start = 0
  for (let hit; (hit = scan.exec(input));) {
    if (values.size > limit) return hiddenContent
    const token = hit[0]
    body += input.slice(start, hit.index)
    start = scan.lastIndex
    const auth = bearer.exec(token)
    if (token.startsWith('://')) {
      const login = token.slice(3, -1)
      remember(login.slice(login.indexOf(':') + 1))
      body += '://'
    } else if (auth) {
      const value = auth[1].split(/[\x60"'，。；,;)\]}|]/, 1)[0]
      if (!value) return hiddenContent
      remember(value)
      body += hiddenContent + auth[1].slice(value.length)
    } else if (/[:=：＝]$/.test(token) || token.startsWith('--')) {
      const tail = input.slice(start)
      const emphasis = /^\*{1,3}(?=[ \t])/.exec(tail)?.[0] ?? ''
      const rest = tail.slice(emphasis.length).trimStart()
      const offset = input.length - rest.length
      // Never guess where an unclosed string, a continuation or a nested
      // secret ends. A header can contain multiple independent values.
      if (!rest || /^(?:---|[-*]\s|[\\[{>|])/.test(rest)) return hiddenContent
      const quotedValue = quoted.exec(rest)
      const scheme = bearer.exec(rest)
      const actual = scheme?.[1].split(/[\x60"'，。；,;)\]}|]/, 1)[0]
      const value = quotedValue?.slice(1).find((v) => v !== undefined) ?? actual ?? bare.exec(rest)?.[0]
      if (value === undefined) return hiddenContent
      const label = token.replace(/\s*[:=：＝]$|\s+$/, '')
      const field = label.replace(/["'*\x60]+$/, '')
      const header = /^(cookie|authorization)$/i.test(field)
      if (header) {
        const nested = bearer.exec(value)?.[1]
        if (nested) remember(nested)
        if (/^cookie$/i.test(field))
          for (const part of value.split(';')) remember(part.slice(part.indexOf('=') + 1).trim())
      }
      let end = offset + (quotedValue?.[0] ?? scheme?.[0] ?? value).length
      if (!quotedValue && (header || /^(?:--)?(?:password|passwd|secret|credential)$/i.test(field))) {
        const line = rest.split(lineBreak, 1)[0]
        for (const part of line.split(/[;\s]+/)) {
          if (part.includes('=') && !part.startsWith('=')) remember(part.slice(part.indexOf('=') + 1))
          else if (!/^(?:bearer|basic)$/i.test(part)) remember(part)
        }
        end = offset + line.length
      }
      if (input[end] === '\\') return hiddenContent
      remember(value)
      const key = hideLabels ? '' : label + emphasis
      body += key + hiddenContent
      scan.lastIndex = start = end
    } else {
      remember(token)
      body += hiddenContent
    }
  }
  body += input.slice(start)
  // Longest first, so a short secret cannot expose the suffix of a longer one.
  if (values.size > limit) return hiddenContent
  for (const value of [...values].sort((a, b) => b.length - a.length)) {
    if (!body.includes(value)) continue
    if (value.length < 3 || body.length > Math.max(8192, 2 * text.length)) return hiddenContent
    body = body.replaceAll(value, hiddenContent)
  }
  if (protectedText(body) || [...values].some((v) => body.includes(v))) return hiddenContent
  return body
}
