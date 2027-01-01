import { createHash } from 'node:crypto'
import { readdir, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { isGroup } from './agent-memory.ts'
import { privateOutput } from './bot-privacy.ts'
import { hasToolMarkup } from './tool-markup.ts'
import { decodeInline, plainReply } from './memory-decision.ts'
import type { ProcessLease, ProcessPool } from './runtime/process-pool.ts'
import type { Conversation, Store } from './store.ts'
import type { Job, Message, Source } from '../shared.ts'

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export type Consultation = {
  pool: ProcessPool
  key: string
  scope: string
  current: () => boolean
  mode: 'combined' | 'answer' | 'blank'
}

function revision(store: Store, id: string, bot: string) {
  const s = store.sessions.get(id)
  const owner = store.accounts.get('admin')
  const config = store.bots.get(bot)
  if (
    !s ||
    s.owner !== 'admin' ||
    s.bot !== bot ||
    s.archived ||
    s.scheduleId ||
    s.code ||
    s.codeVersion ||
    isGroup(s) ||
    !owner?.enabled ||
    owner.role !== 'admin' ||
    !config?.enabled ||
    config.backend !== 'personal'
  )
    return
  return digest([
    config,
    s.links,
    s.inbox,
    s.teamFloor,
    s.teamEpoch,
    s.teamSources,
    s.botModel,
    owner.ids,
    store.memory.version(bot, 'admin'),
    store.memory.boundary(s),
  ])
}

// Only the installed hub owns a pool. Other callers (reviews, scheduled jobs,
// workers and delegated tasks) cannot opt themselves into an existing session.
export function privateConsultation(
  pool: ProcessPool | undefined,
  store: Store,
  s: Conversation,
  q: Message,
  combined: boolean,
  hasMaterial: boolean,
  roots?: string[],
): Consultation | undefined {
  if (!pool || !s.bot || !store.timeouts.warmMinutes || hasMaterial || q.imageIds?.length || q.mrReview)
    return
  const id = s.id,
    bot = s.bot
  const web = q.source === 'web' && !s.inbox && !s.links.length && !s.replyTo
  const direct =
    q.source === 'feishu' &&
    s.inbox === 'feishu' &&
    s.replyTo &&
    !s.replyTo.group &&
    !s.replyTo.thread &&
    s.replyOrigin?.sender &&
    s.replyOrigin.scope
  if (!web && !direct) return
  const stamp = revision(store, id, bot)
  if (!stamp) return
  return {
    pool,
    key: 'private:' + id,
    scope: digest([stamp, q.source, s.replyTo?.chat, s.replyOrigin?.sender, s.replyOrigin?.scope, roots]),
    current: () => revision(store, id, bot) === stamp,
    mode: combined ? 'combined' : 'answer',
  }
}

// Membership and visible group history can change between any two messages.
// A group may borrow only a process which has never seen a user message.
export function groupConsultation(
  pool: ProcessPool | undefined,
  store: Store,
  bot: string,
  e: Source,
): Consultation | undefined {
  if (!pool || !e.group || !e.sender || !store.timeouts.warmMinutes) return
  const scope = digest([bot, e.platform, e.chat, e.threadId, e.root, e.sender])
  const config = store.bots.get(bot)
  if (!config?.enabled) return
  const stamp = digest(config)
  return {
    pool,
    key: 'blank:' + scope,
    scope,
    current: () => digest(store.bots.get(bot) ?? null) === stamp,
    mode: 'blank',
  }
}

type Entry = { role: string; content: string }
function continuation(mode: Consultation['mode'], prompt: string) {
  if (mode === 'blank') return { history: 'blank', delta: prompt, details: null, next: () => undefined }
  const data = JSON.parse(prompt)
  const { history, question, ...details } =
    mode === 'combined'
      ? data
      : {
          history: data.slice(0, -1),
          question: data.at(-1).content,
        }
  if (!Array.isArray(history) || typeof question !== 'string') throw Error('咨询上下文不完整')
  // Require byte-equivalent visible history, including its order. A clipped,
  // filtered, redacted or newly recalled row forces a completely clean start.
  return {
    history: digest(history),
    details,
    delta:
      mode === 'combined'
        ? JSON.stringify({ question })
        : JSON.stringify([{ role: 'user', content: question }]),
    next(raw: string) {
      let answer = raw
      if (mode === 'combined' && !plainReply(raw)) {
        const decoded = decodeInline(raw)
        if (
          !decoded ||
          decoded.memory.action !== 'keep' ||
          !Array.isArray(decoded.memory.used) ||
          Object.keys(decoded.memory).some((k) => !['action', 'used'].includes(k)) ||
          !decoded.memory.used.every(
            (n: unknown) =>
              typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= details.records.length,
          )
        )
          return
        answer = decoded.answer
      }
      if (mode === 'combined' && (hasToolMarkup(answer) || privateOutput(answer))) return
      const pair: Entry[] = [
        { role: 'user', content: question },
        { role: 'assistant', content: answer },
      ]
      return digest([...history, ...pair])
    },
  }
}

// Compare the actual staged, non-executable plugin, not only its directory name.
// Nothing from stdin, skill text or the environment is stored in the pool key.
export async function assistantTag(
  ctx: Consultation,
  job: Job,
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  plugin?: string,
) {
  const files: string[] = []
  if (plugin) {
    const dir = join(plugin, 'skills')
    const names = await readdir(dir).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return []
      throw err
    })
    for (const name of names.sort())
      files.push(digest([name, await readFile(join(dir, name, 'SKILL.md'), 'utf8')]))
  }
  const config = join(env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), '.claude'))
  const settings = await Promise.all(
    ['settings.json', '.credentials.json'].map(async (name) => {
      try {
        const info = await stat(join(config, name))
        return [info.dev, info.ino, info.mtimeMs, info.ctimeMs, info.size]
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === 'ENOENT' ? null : crypto.randomUUID()
      }
    }),
  )
  const input = continuation(ctx.mode, job.prompt)
  const tag = digest([
    ctx.mode,
    ctx.scope,
    input.details,
    args.map((a) => (a === plugin ? 'plugin' : a)),
    Object.entries(env).map(([k, v]) => [
      k,
      ctx.mode === 'blank' && v?.startsWith(cwd) ? v.slice(cwd.length) : v,
    ]),
    settings,
    files,
  ])
  return { tag, ...input }
}

export function keepProcess(ctx: Consultation, lease: ProcessLease, cwd: string, next: string) {
  if (!ctx.current()) return false
  lease.current = ctx.current
  if (!ctx.pool.put(ctx.key, lease, { id: next })) return false
  lease.cleanup ??= () => rm(cwd, { recursive: true, force: true })
  return true
}
