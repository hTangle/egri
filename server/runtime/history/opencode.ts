import { openCodeBoundary } from '../opencode-api.ts'
import { execFile } from 'node:child_process'
import { ensure } from '../../hub.ts'
import { agentEnv } from '../execute.ts'
import { obj, str } from '../protocol.ts'
import { changed, entry, frames, maxBytes, maxEntries, missing, texts, transcript } from './types.ts'
import type { Line, Reader, Target } from './types.ts'

const valid = /^ses_[a-zA-Z0-9_-]{1,140}$/
async function session(target: Target, args: string[], signal?: AbortSignal) {
  const { directory: cwd, file } = target
  const output = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      file,
      ['session', ...args, '--standalone'],
      {
        cwd,
        env: { ...agentEnv(process.env), PWD: cwd },
        signal,
        timeout: 20000,
        maxBuffer: maxBytes,
        encoding: 'utf8',
      },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    )
    child.stdin?.end()
  })
  return JSON.parse(output) as unknown
}

export function openCodeExport(data: unknown, id: string, dir: string) {
  const root = obj(data),
    info = obj(root.info),
    time = obj(info.time)
  ensure(
    info.id === id && obj(info.location).directory === dir && !info.parentID && !time.archived,
    missing,
    404,
  )
  ensure(Number(time.busy || 0) <= Number(time.idle || 0), changed, 409)
  const lines: Line[] = []
  const seen = new Set<string>()
  for (const m of frames(root.messages)) {
    if (m.type !== 'user' && m.type !== 'assistant') continue
    const key = str(m.id)
    if (key && seen.has(key)) continue
    if (key) seen.add(key)
    // OpenCode v2 forks immediately before a user message, preserving the prior tool results.
    const previous = lines.at(-1)
    if (m.type === 'user' && previous?.role === 'agent' && openCodeBoundary.test(key)) previous.point = key
    const text = m.type === 'user' ? str(m.text) : texts(m.content).join('')
    lines.push({ role: m.type === 'user' ? 'user' : 'agent', text, time: Number(obj(m.time).created) || 0 })
  }
  return transcript(
    entry(
      id,
      str(info.title),
      lines.findLast((m) => m.role === 'user')?.text || '',
      Number(time.updated) || 0,
    ),
    lines,
  )
}

// ACP v2 can acknowledge a slash command before its native assistant message
// exists. Only read a single, newly-created turn. Never replay or resubmit.
export async function commandResult(target: Target, id: string, since: number, signal: AbortSignal) {
  ensure(valid.test(id), missing, 404)
  const { setTimeout: sleep } = await import('node:timers/promises')
  let delay = 350
  while (!signal.aborted) {
    await sleep(delay, undefined, { signal })
    const root = obj(await session(target, ['export', id], signal))
    const info = obj(root.info)
    ensure(info.id === id && obj(info.location).directory === target.directory, changed, 409)
    const recent = frames(root.messages).filter((m) => Number(obj(m.time).created) >= since)
    const users = recent.filter((m) => m.type === 'user')
    ensure(users.length === 1, changed, 409)
    if (recent.at(-1)?.type === 'idle' || Number(obj(info.time).idle) >= since) {
      const answer = recent
        .slice(recent.indexOf(users[0]) + 1)
        .filter((m) => m.type === 'assistant')
        .flatMap((m) => texts(m.content))
        .join('\n')
      ensure(answer.trim(), changed, 409)
      return answer
    }
    delay = Math.min(5000, delay * 2)
  }
  throw Error('cancelled')
}

export const openCodeHistory: Reader = {
  async list(target) {
    // A shared project ID can include other repositories with no Git commits.
    return frames(await session(target, ['list', '--format', 'json', '--max-count', String(maxEntries)]))
      .filter((r) => r.directory === target.directory && valid.test(str(r.id)) && !r.parentID)
      .map((r) => entry(str(r.id), str(r.title), '', Number(r.updated) || 0))
  },
  async read(target, id) {
    ensure(valid.test(id), missing, 404)
    const rows = await this.list(target)
    ensure(
      rows.some((r) => r.id === id),
      missing,
      404,
    )
    return openCodeExport(await session(target, ['export', id]), id, target.directory)
  },
}
