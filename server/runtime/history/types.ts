import type { NativeEntry } from '../../../shared.ts'
import { ensure } from '../../hub.ts'
import type { RuntimeAgent, Frame } from '../protocol.ts'
import { obj, str } from '../protocol.ts'
import { originalQuestion, splitTitle } from '../title.ts'

export type Target = { agent: RuntimeAgent; directory: string; file: string }
export type Line = { point?: string; role: 'user' | 'agent'; text: string; time: number }
export type Transcript = { entry: NativeEntry; lines: Line[] }
export type Reader = {
  list(target: Target): Promise<NativeEntry[]>
  read(target: Target, nativeId: string): Promise<Transcript>
}
export const missing = '找不到该项目的原生会话，请刷新历史并检查 CLI 账号与目录'
export const changed = '原生历史在读取期间发生变化，请稍后刷新重试'
export const tooLarge = '原生会话超出单次读取上限，未导入任何消息'
export const maxBytes = 32 * 1024 * 1024
export const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i
export const maxEntries = 500

export function frames(value: unknown): Frame[] {
  ensure(Array.isArray(value), '原生历史格式不兼容', 502)
  return value.map(obj)
}

export function texts(parts: unknown) {
  if (typeof parts === 'string') return [parts]
  if (!Array.isArray(parts)) return []
  return parts
    .map(obj)
    .filter((p) => p.type === 'text' && !p.ignored && !p.synthetic)
    .map((p) => str(p.text))
}

export function entry(id: string, title: string, preview: string, modified: number): NativeEntry {
  preview = originalQuestion(preview)
  const compact = (s: string, n: number) => s.replace(/\s+/g, ' ').trim().slice(0, n)
  return { id, title: compact(title || preview, 90) || id, preview: compact(preview, 240), modified }
}

export function transcript(meta: NativeEntry, rows: Line[]): Transcript {
  const lines = rows
    .map((row) => ({
      ...row,
      text: row.role === 'user' ? originalQuestion(row.text) : splitTitle(row.text).body,
    }))
    .filter((row) => row.text.trim())
  ensure(
    lines.some((row) => row.role === 'user'),
    '该会话没有可导入的用户正文',
    409,
  )
  ensure(
    lines.length <= 20000 &&
      lines.every((m) => m.text.length <= 300000) &&
      lines.reduce((len, row) => len + Buffer.byteLength(row.text), 0) <= maxBytes,
    tooLarge,
    413,
  )
  return { entry: meta, lines }
}
