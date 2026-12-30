import { inspectCodex as inspect } from '../inspect-codex.ts'
import { ensure } from '../../hub.ts'
import { obj, str } from '../protocol.ts'
import type { Frame } from '../protocol.ts'
import type { Line, Reader } from './types.ts'
import { changed, entry, frames, maxEntries, missing, texts, tooLarge, transcript, uuid } from './types.ts'

const sources = ['cli', 'vscode', 'exec', 'appServer']

const matches = (t: Frame, dir: string) =>
  t.cwd === dir && uuid.test(str(t.id)) && sources.includes(str(t.source)) && !t.ephemeral
const summary = (t: Frame) =>
  entry(str(t.id), str(t.name), str(t.preview), (Number(t.updatedAt) || 0) * 1000)

export function codexLines(turns: Frame[], points = false) {
  const lines: Line[] = []
  const seen = new Set<string>()
  for (const turn of turns) {
    ensure(turn.status !== 'inProgress' && (!turn.itemsView || turn.itemsView === 'full'), changed, 409)
    for (const item of frames(turn.items)) {
      const user = item.type === 'userMessage'
      if (!user && item.type !== 'agentMessage') continue
      const key = JSON.stringify([turn.id, item.id])
      if (item.id && seen.has(key)) continue
      if (item.id) seen.add(key)
      const text = user ? texts(item.content).join('\n') : str(item.text)
      const time = Number(user ? turn.startedAt : turn.completedAt) || 0
      lines.push({
        ...(points && turn.status === 'completed' && uuid.test(str(turn.id))
          ? { point: str(turn.id) }
          : {}),
        role: user ? 'user' : 'agent',
        text,
        time: time * 1000,
      })
    }
  }
  return lines
}

export const codexHistory: Reader = {
  list(target) {
    return inspect(target, async (call) => {
      const rows = []
      let cursor = ''
      for (let i = 0; i < 10; i++) {
        const page = await call('thread/list', {
          cwd: target.directory,
          sourceKinds: sources,
          modelProviders: [],
          sortKey: 'updated_at',
          limit: 100,
          cursor: cursor || undefined,
        })
        rows.push(
          ...frames(page.data)
            .filter((t) => matches(t, target.directory))
            .map(summary),
        )
        cursor = str(page.nextCursor)
        if (!cursor || rows.length >= maxEntries) break
      }
      return rows.slice(0, maxEntries)
    })
  },
  async read(target, threadId) {
    ensure(uuid.test(threadId), missing, 404)
    return inspect(target, async (call) => {
      async function read(includeTurns = false) {
        const t = obj((await call('thread/read', { threadId, includeTurns })).thread)
        ensure(t.id === threadId && matches(t, target.directory), missing, 404)
        ensure(obj(t.status).type !== 'active', changed, 409)
        return t
      }
      const t = await read()
      const turns: Frame[] = []
      let cursor = ''
      do {
        const page = await call('thread/turns/list', {
          threadId,
          sortDirection: 'asc',
          itemsView: 'full',
          limit: 50,
          cursor: cursor || undefined,
        })
        if (page.legacy) {
          turns.push(...frames((await read(true)).turns))
          break
        }
        turns.push(...frames(page.data))
        ensure(turns.length <= 20000, tooLarge, 413)
        cursor = str(page.nextCursor)
      } while (cursor)
      ensure((await read()).updatedAt === t.updatedAt, changed, 409)
      return transcript(summary(t), codexLines(turns, true))
    })
  },
}
