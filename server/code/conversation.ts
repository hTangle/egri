import { assistantLimits, type Bot, type Source } from '../../shared.ts'
import { safeContent } from '../assistant-content.ts'
import { hideLocalPaths } from '../assistant-paths.ts'
import { privateOutput } from '../bot-privacy.ts'
import { shareableText } from '../runtime/steps.ts'
import { hash } from '../store.ts'
import { repositoryIdentity } from './projects.ts'
import type { Choice } from './repository-defaults.ts'

const windowMs = 30 * 60_000
type Turn = {
  time: number
  scope: string
  repositories: { name: string; identity: string }[]
  question: string
  versions: string[]
  branches: string[]
  paths: string[]
}
export type PreviousSearch = Pick<Turn, 'question' | 'versions' | 'branches' | 'paths'> & {
  repositories: Choice[]
}

// The cache is a search hint only. It never holds source text, a grant, an
// absolute path or a model session. A quote must resolve to its own message.
function key(e: Source, id?: string) {
  return hash(
    JSON.stringify([e.platform, e.group, e.chat, e.sender, id ? ['message', id] : ['room', e.threadId]]),
  )
}

export function contextLimit(bot: Bot, e: Source) {
  const limits = assistantLimits(bot)
  if (e.group) return 0
  return limits.historyMessages > 1 ? Math.min(800, limits.historyChars) : 0
}

export async function safeQuestion(raw: string, bot: Bot, limit: number) {
  if (!limit || privateOutput(raw, bot) || !shareableText('question', raw) || !(await safeContent(raw)))
    return
  return hideLocalPaths(raw).slice(0, limit)
}

export class CodeConversations {
  private recent = new Map<string, Turn>()

  clear() {
    this.recent.clear()
  }

  forget(e: Source) {
    if (e.threadId || !(e.root || e.parent)) this.recent.delete(key(e))
  }

  remember(e: Source, turn: Omit<Turn, 'time'>, replies: string[]) {
    const row = { ...turn, time: Date.now() }
    const keys = [key(e, e.id), ...replies.map((id) => key(e, id))]
    if (e.threadId || !(e.root || e.parent)) keys.push(key(e))
    for (const k of keys) {
      this.recent.delete(k)
      this.recent.set(k, row)
    }
    while (this.recent.size > 256) this.recent.delete(this.recent.keys().next().value!)
  }

  previous(e: Source, scope: string) {
    const ids = e.threadId ? [key(e), ...(e.root ? [key(e, e.root)] : [])] : [key(e, e.parent || e.root)]
    for (const k of ids) {
      const row = this.recent.get(k)
      if (!row) continue
      if (row.scope !== hash(scope) || Date.now() - row.time > windowMs) {
        this.recent.delete(k)
        return
      }
      if (e.created && e.created < row.time) return
      return row
    }
  }
}

// Only reselect from the current authorized catalog. Directory replacement,
// renames and partial loss of a comparison invalidate the whole hint.
export function reselect(turn: Turn, choices: Choice[]) {
  const picked: Choice[] = []
  for (const saved of turn.repositories) {
    const repo = choices.find((r) => r.name === saved.name)
    if (!repo) return
    try {
      if (hash(JSON.stringify([repo.directory, repositoryIdentity(repo.directory)])) !== saved.identity)
        return
    } catch {
      return
    }
    picked.push(repo)
  }
  return picked
}
