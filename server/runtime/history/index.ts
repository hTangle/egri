import { randomUUID } from 'node:crypto'
import { agentName, isAcpPlugin } from '../../../shared.ts'
import type { Compaction, NativeEntry, RemoteSession, TurnUsage } from '../../../shared.ts'
import { ensure, Problem } from '../../hub.ts'
import type { Store, Records } from '../../store.ts'
import type { NativeAgent } from '../protocol.ts'
import { claudeHistory } from './claude.ts'
import { codexHistory } from './codex.ts'
import { openCodeHistory } from './opencode.ts'
import type { Line, Target, Reader, Transcript } from './types.ts'
import { changed, missing, tooLarge } from './types.ts'

const sources: Record<NativeAgent, Reader> = {
  claude: claudeHistory,
  codex: codexHistory,
  opencode: openCodeHistory,
}
export type Session = RemoteSession & {
  todos?: import('../todos.ts').Todo[]
  dormantTasks?: import('../todos.ts').Todo[]
  agent: Target['agent']
  mrReview?: true
  dispatchTurn?: true
  reviewMetrics?: import('../../../shared.ts').ReviewMetrics
  checkpoint?: import('../turn-outcome.ts').Checkpoint
  outcome?: import('../../../shared.ts').TurnOutcome
  codexGatewayModel?: string
  titlePending?: boolean
  usage?: TurnUsage
  compaction?: Compaction
}

export function newSession(
  { agent, directory }: Pick<Target, 'agent' | 'directory'>,
  plugin?: Session['plugin'],
): Session {
  return {
    id: randomUUID(),
    machine: 'local',
    directory,
    title: '新会话 · ' + agentName({ agent, plugin }),
    ...(plugin ? { plugin } : {}),
    agent,
    active: true,
    thinking: false,
    local: false,
    pending: 0,
    updated: Date.now(),
    model: '',
    effort: '',
    collaboration: '',
    tier: '',
    permission: 'default',
    links: [],
  }
}

// Compare the ordered prefix so that intentional repeats remain separate turns.
function canonical(s: string) {
  return s.replace(/\r\n/g, '\n').trim()
}
export function additions(previous: Line[], next: Line[]) {
  ensure(
    previous.length <= next.length &&
      previous.every(
        (line, i) => line.role === next[i].role && canonical(line.text) === canonical(next[i].text),
      ),
    '两边的历史已分歧，保留现有记录。请先在原生 CLI 核对会话。',
    409,
  )
  return next.slice(previous.length)
}

export class History {
  private store: Store
  private sessions: Records<Session>
  private readers: Record<NativeAgent, Reader>
  private reads = new Map<string, Promise<Transcript>>()
  constructor(
    store: Store,
    sessions: Records<Session>,
    readers: Partial<Record<NativeAgent, Reader>> = {},
  ) {
    this.store = store
    this.sessions = sessions
    this.readers = { ...sources, ...readers }
    store.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS runtime_native_identity ON runtime_sessions(
      json_extract(json,'$.agent'),json_extract(json,'$.directory'),json_extract(json,'$.nativeId')
    ) WHERE json_extract(json,'$.nativeId') IS NOT NULL`)
  }
  private mapped(target: Target) {
    return new Map(
      this.sessions
        .all()
        .filter((s) => s.nativeId && s.directory === target.directory && s.agent === target.agent)
        .map((s) => [s.nativeId!, s]),
    )
  }
  lookup(target: Pick<Session, 'agent' | 'directory'>, nativeId: string): Session | undefined {
    const row = this.store.db
      .prepare(
        `SELECT id FROM runtime_sessions
      WHERE json_extract(json,'$.nativeId') IS NOT NULL
        AND json_extract(json,'$.agent')=? AND json_extract(json,'$.directory')=?
        AND json_extract(json,'$.nativeId')=?`,
      )
      .get(target.agent, target.directory, nativeId)
    return row ? this.sessions.get(String(row.id)) : undefined
  }
  async list(target: Target): Promise<NativeEntry[]> {
    ensure(!isAcpPlugin(target.agent), '插件未提供原生历史', 403)
    let rows
    try {
      rows = await this.readers[target.agent].list(target)
    } catch (e) {
      if (e instanceof Problem) throw e
      throw new Problem('原生历史读取失败，请检查本机 CLI 版本和项目配置', 502)
    }
    const mapped = this.mapped(target)
    const unique = new Map<string, NativeEntry>()
    for (const row of rows.sort((a, b) => b.modified - a.modified)) {
      if (unique.has(row.id)) continue
      const s = mapped.get(row.id)
      unique.set(row.id, { ...row, existing: s ? { id: s.id, active: s.thinking } : undefined })
    }
    return [...unique.values()]
  }
  // Concurrent readers share IO. Each caller still checks its own access and the latest SQLite state.
  private read(target: Target, nativeId: string) {
    ensure(!isAcpPlugin(target.agent), '插件未提供原生历史', 403)
    const key = JSON.stringify([target.agent, target.directory, nativeId])
    const current = this.reads.get(key)
    if (current) return current
    const task = this.readers[target.agent]
      .read(target, nativeId)
      .catch((e: unknown) => {
        if (e instanceof Problem) throw e
        if ((e as NodeJS.ErrnoException)?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
          throw new Problem(tooLarge, 413)
        throw new Problem('原生会话读取失败，请检查 CLI 版本或刷新历史', 502)
      })
      .finally(() => this.reads.delete(key))
    this.reads.set(key, task)
    return task
  }
  async comparison(target: Target, s: Session, guard: () => void) {
    const local = this.previous(s.id)
    const native = s.nativeId ? await this.read(target, s.nativeId) : undefined
    guard()
    if (native) ensure(native.entry.id === s.nativeId, missing, 409)
    const lines = native?.lines ?? []
    let same = 0
    while (
      same < local.length &&
      same < lines.length &&
      local[same].role === lines[same].role &&
      canonical(local[same].text) === canonical(lines[same].text)
    )
      same++
    return { local, lines, same }
  }
  private previous(id: string): Line[] {
    const rows = this.store.db
      .prepare(
        `SELECT json FROM runtime_messages
      WHERE session=? AND json_extract(json,'$.role') IN ('user','agent')
      AND json_extract(json,'$.scheduleReceipt') IS NULL ORDER BY seq`,
      )
      .all(id)
    return rows.map((row) => JSON.parse(String(row.json)))
  }
  async interrupted(target: Target, s: Session, turn: string, shutdown: boolean) {
    const from = this.store.db
      .prepare("SELECT seq,json FROM runtime_messages WHERE session=? AND json_extract(json,'$.id')=?")
      .get(s.id, turn)
    const native = await this.read(target, s.nativeId!)
    // Only a shutdown initiated by this runtime can account for Claude's synthetic interruption line.
    const end = native.lines.at(-1)
    const interrupted =
      shutdown &&
      s.agent === 'claude' &&
      end?.role === 'user' &&
      end.text === '[Request interrupted by user]'
    const lines = interrupted ? native.lines.slice(0, -1) : native.lines
    const index = lines.findLastIndex((row) => row.role === 'user')
    const user = lines[index]
    ensure(
      from &&
        native.entry.id === s.nativeId &&
        user &&
        canonical(user.text) === canonical(JSON.parse(String(from.json)).text),
      '原生会话无法对应中断的任务，未自动续接。',
      409,
    )
    // A reply recorded only by the CLI may have completed the request while Egri was down.
    const replies = this.store.db
      .prepare(
        "SELECT json_extract(json,'$.text') AS text FROM runtime_messages WHERE session=? AND seq>? AND json_extract(json,'$.role')='agent' ORDER BY seq",
      )
      .all(s.id, from.seq)
    const saved = replies.map((r) => canonical(String(r.text))).join('')
    ensure(
      lines
        .slice(index + 1)
        .map((r) => canonical(r.text))
        .join('') === saved,
      '原生会话无法对应中断的任务，未自动续接。',
      409,
    )
  }
  async check(target: Target, s: Session, guard: () => void) {
    const source = await this.read(target, s.nativeId!)
    guard()
    ensure(source.entry.id === s.nativeId, missing, 409)
    ensure(
      !additions(this.previous(s.id), source.lines).length,
      '原生会话有新消息，请在会话设置中同步原生记录后再发送。',
      409,
    )
  }
  async import(
    target: Target,
    nativeId: string,
    guard: () => void,
    modified?: number,
    fork?: { from: string; end: number },
  ) {
    const source = await this.read(target, nativeId)
    guard()
    ensure(source.entry.id === nativeId, missing, 409)
    ensure(modified === undefined || source.entry.modified === modified, changed, 409)
    return this.store.transaction(() => {
      const existing = this.lookup(target, nativeId)
      if (fork) {
        ensure(!existing && source.lines.length === fork.end, '分叉内容已变化，请检查原生历史', 409)
        ensure(!additions(this.previous(fork.from).slice(0, fork.end), source.lines).length, changed, 409)
      }
      ensure(!existing?.thinking, '该会话正在执行，请结束后再同步', 409)
      const s: Session = existing ?? {
        ...newSession(target),
        nativeId,
        active: false,
        title: source.entry.title,
        updated: source.entry.modified || Date.now(),
      }
      const added = existing ? additions(this.previous(s.id), source.lines) : source.lines
      if (added.length) {
        const write = this.store.db.prepare('INSERT INTO runtime_messages(session,json) VALUES(?,?)')
        for (const line of added) {
          const row = {
            id: randomUUID(),
            role: line.role,
            text: line.text,
            time: line.time || source.entry.modified || s.updated,
          }
          write.run(s.id, JSON.stringify(row))
        }
      }
      // A thread created by Egri can later be continued from the CLI as well.
      if (added.length || !s.imported)
        this.sessions.put({
          ...s,
          todos: added.length ? undefined : s.todos,
          dormantTasks: added.length ? undefined : s.dormantTasks,
          imported: true,
          updated: Math.max(s.updated, source.entry.modified),
        })
      return { id: s.id, added: added.length }
    })
  }
}
