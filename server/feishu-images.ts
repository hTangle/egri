import type { Client } from '@larksuiteoapi/node-sdk'
import { pictureLimitMessage, pictureLimits, pictureBytes } from '../shared.ts'
import { ensure, Problem } from './hub.ts'
import { normalizePicture, type Picture } from './images.ts'

type Attachment = { message: string; keys: string[]; limit?: number }
export const imageDownloadTimeout = (count: number) => Math.min(120000, Math.max(20000, count * 3000))
export type ReadImages = (attachment: Attachment, signal: AbortSignal) => Promise<Picture[]>
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

// Use the SDK's signed message-resource API only. Never fetch arbitrary links.
export function feishuContent(kind: string, raw: string) {
  let body: Record<string, unknown>
  try {
    body = object(JSON.parse(raw))
  } catch {
    return
  }
  const keys = new Set<string>()
  const addressed: string[] = []
  let text = ''
  if (kind === 'text' && typeof body.text === 'string') text = body.text
  else if (kind === 'image' && typeof body.image_key === 'string') keys.add(body.image_key)
  else if (kind === 'post') {
    if (!Array.isArray(body.content)) body = object(body.zh_cn ?? body.en_us ?? body.ja_jp)
    if (!Array.isArray(body.content)) return
    const lines: string[] = []
    if (typeof body.title === 'string' && body.title.trim()) lines.push(body.title)
    for (const row of body.content) {
      if (!Array.isArray(row)) continue
      let line = ''
      for (const cell of row) {
        const item = object(cell)
        if (item.tag === 'img' && typeof item.image_key === 'string') keys.add(item.image_key)
        if (item.tag === 'at' && typeof item.user_id === 'string') addressed.push(item.user_id)
        if (['text', 'a', 'md', 'code_block'].includes(String(item.tag)) && typeof item.text === 'string')
          line += item.text
      }
      if (line.trim()) lines.push(line)
    }
    text = lines.join('\n')
  } else return
  return { text, keys: [...keys], addressed }
}

export function feishuImages(
  api: Pick<Client['im']['messageResource'], 'get'>,
  connection: AbortSignal,
): ReadImages {
  return async ({ message, keys, limit = pictureLimits.default }, job) => {
    ensure(
      keys.length && keys.length <= limit && keys.length <= pictureLimits.max,
      pictureLimitMessage(limit),
    )
    ensure(new Set(keys).size === keys.length, '重复的飞书图片标识')
    ensure(
      [message, ...keys].every((v) => /^[a-zA-Z0-9_-]{1,200}$/.test(v)),
      '无效的飞书图片标识',
    )
    const stop = new AbortController()
    const signal = AbortSignal.any([
      connection,
      job,
      stop.signal,
      AbortSignal.timeout(imageDownloadTimeout(keys.length)),
    ])
    const result: Picture[] = []
    let next = 0
    async function download() {
      while (next < keys.length) {
        const index = next++
        const key = keys[index]
        signal.throwIfAborted()
        const request = api.get({ path: { message_id: message, file_key: key }, params: { type: 'image' } })
        let cancel!: () => void
        const aborted = new Promise<never>((_, reject) => {
          cancel = () => reject(Error('cancelled'))
          signal.addEventListener('abort', cancel, { once: true })
        })
        const stream = await Promise.race([
          request.then((response) => {
            const stream = response.getReadableStream()
            if (signal.aborted) stream.destroy()
            return stream
          }),
          aborted,
        ]).finally(() => signal.removeEventListener('abort', cancel))
        signal.throwIfAborted()
        const destroy = () => {
          stream.destroy()
        }
        signal.addEventListener('abort', destroy, { once: true })
        try {
          let size = 0
          const parts: Buffer[] = []
          for await (const block of stream) {
            const bytes = Buffer.from(block)
            size += bytes.length
            ensure(size <= pictureBytes, '每张图片不能超过 10 MB', 413)
            parts.push(bytes)
          }
          signal.throwIfAborted()
          result[index] = await normalizePicture(Buffer.concat(parts))
        } finally {
          signal.removeEventListener('abort', destroy)
          stream.destroy()
        }
      }
    }
    try {
      // Keep the original order and bound simultaneous downloads and decodes.
      await Promise.all([download(), download()])
      signal.throwIfAborted()
      return result
    } catch (err) {
      stop.abort()
      if (err instanceof Problem) throw err
      throw new Problem('无法读取飞书图片，请检查机器人消息资源权限，或重新发送原图。')
    }
  }
}
