import { hasToolMarkup } from '../../tool-markup.ts'
import type { Output } from '../protocol.ts'

function possibleEnvelope(text: string) {
  if (!text || '<!--egri-title:'.startsWith(text.toLowerCase())) return true
  const starts = ['[工具调用', '<function', '<parameter', '<|', '<｜']
  return starts.some((prefix) => prefix.startsWith(text) || text.startsWith(prefix))
}

// Some providers end with only a textual tool envelope and no tool event.
// Never turn generated text into a permission request or an executable call.
export class PiReply {
  private prefix = ''
  private streaming = false
  hasBody = false

  delta(out: Output, key: string, chunk: string) {
    if (this.streaming) return out.delta(key, chunk)
    this.prefix += chunk
    const header = /^\s*<!--\s*egri-title\s*:[\s\S]*?-->/i.exec(this.prefix)
    if (header) {
      // Preserve first-token title updates, even when a long tool call follows.
      out.delta(key, header[0])
      this.prefix = this.prefix.slice(header[0].length)
    }
    const text = this.prefix.trimStart()
    if (/^<!--egri-title:/.test(text) && text.length < 512) return
    if (this.prefix.length < 8192 && possibleEnvelope(text)) return
    this.hasBody ||= !!text
    this.streaming = true
    out.delta(key, this.prefix)
    this.prefix = ''
  }

  finish(out: Output, key: string) {
    const body = this.prefix.trim()
    const malformed =
      /^\[工具调用\s*[:：]\s*[\w.-]+\s*\]$/u.test(body) ||
      (/^<(?:function[=\s]|parameter\s+name=)/i.test(body) && /<\/function>$/i.test(body)) ||
      (body.startsWith('<') && hasToolMarkup(body))
    if (!malformed) {
      this.hasBody ||= !!body
      if (this.prefix) out.delta(key, this.prefix)
    }
    out.finish(key)
    this.prefix = ''
    this.streaming = false
    return malformed
  }
}
