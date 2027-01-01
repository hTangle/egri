/*
MIT License

Copyright (c) 2026 The Latch Authors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
export const STREAM_BODY_ELEMENT_ID = 'stream_body'
export const REPLY_BODY_ELEMENT_ID = 'reply_body'
const platformMarkup =
  /!\[|<\s*\/?\s*(?:at|person|img|image|a|button|interactive_container)\b|&(?:lt\b|amp;|#)/iu
const nonWebLink =
  /\]\((?!\s*<?https?:\/\/)|^ {0,3}\[[^\]\n]+\]:(?!\s*<?https?:\/\/)|<(?!https?:\/\/)[a-z][a-z\d+.-]*:/imu
export function canRenderInCardKit(text: string, outsideCode = text) {
  return (
    text.trim().length > 0 &&
    text.length <= 4e3 &&
    !platformMarkup.test(text) &&
    !nonWebLink.test(outsideCode)
  )
}
export function compactCardSummary(text: string, fallback = '新回复') {
  const flat = text
    .replace(/```[A-Za-z0-9_-]*\n?/gu, ' ')
    .replace(/[`#>*_~]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
  if (!flat) return fallback
  const clipped = flat.length > 60 ? `${flat.slice(0, 59).replace(/[\uD800-\uDBFF]$/u, '')}…` : flat
  return clipped || fallback
}
export function buildStreamingCardData(initialContent: string, summary: string) {
  return {
    type: 'card_json',
    data: JSON.stringify({
      schema: '2.0',
      config: {
        streaming_mode: true,
        update_multi: true,
        summary: { content: compactCardSummary(summary, '正在思考…') },
        streaming_config: {
          print_frequency_ms: { default: 50, android: 50, ios: 50, pc: 50 },
          print_step: { default: 2, android: 2, ios: 2, pc: 2 },
          print_strategy: 'fast',
        },
      },
      body: {
        elements: [
          {
            tag: 'markdown',
            content: initialContent,
            element_id: STREAM_BODY_ELEMENT_ID,
          },
        ],
      },
    }),
  }
}
export function buildStreamContentPayload(content: string, sequence: number, uuid: string) {
  return { content, sequence, uuid }
}
