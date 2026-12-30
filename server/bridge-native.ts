import { z } from 'zod'
import { nativeAgents } from '../shared.ts'
import type { NativeEntry } from '../shared.ts'
import type { SessionBridge } from './bridge.ts'
import { ensure, Problem } from './hub.ts'

const identifier = z.string().regex(/^[\w-][\w.:-]{0,255}$/)
const source = z.object({
  id: identifier,
  directory: z.string().min(1).max(1500),
  agent: z.enum(nativeAgents),
})
export const historyRequest = source.extend({ op: z.literal('nativeHistory') })
export const importRequest = source.extend({ op: z.literal('importNative'), nativeId: identifier })
type Source = z.infer<typeof source>
type ImportRequest = z.infer<typeof importRequest>
type Entry = {
  id: string
  title?: string
  cwd?: string
  lastUserMessage?: string
  modifiedAt: number
  messageCount?: number
}
type Imported = { id: string; action: 'created' | 'updated' | 'unchanged' | 'opened' }

export function importProblem(code?: string) {
  if (code === 'transcript_diverged')
    return new Problem('原生历史与已导入记录不一致，请先打开已有会话核对', 409)
  if (code === 'already_in_bridge') return new Problem('已有会话包含其他消息，请直接打开已有会话', 409)
  if (code === 'session_active') return new Problem('会话已在设备上运行，请刷新列表并打开已有会话', 409)
  if (code === 'not_found') return new Problem('原生会话已不可用，请刷新列表', 404)
  return new Problem('原生会话导入失败，请检查设备及历史记录', 502)
}

// Keep concurrent requests scoped to a single authenticated Hub connection.
// Durable identity and transcript conflict detection belong to the remote service.
export class NativeHistory {
  private pending = new Map<string, Promise<Imported>>()
  private remote: SessionBridge
  constructor(remote: SessionBridge) {
    this.remote = remote
  }

  async list({ id, directory, agent }: Source): Promise<NativeEntry[]> {
    ensure(!this.remote.hub.demo, '演示环境不提供原生历史', 403)
    const machine = (await this.remote.machines()).find((m) => m.id === id)
    ensure(machine?.roots.includes(directory), '请选择此运行设备上已配置的工作目录')
    const query = new URLSearchParams({ machineId: id, cwd: directory })
    const [result, sessions] = await Promise.all([
      this.remote.get<{ machineId: string; sessions: Entry[] }>(agent + '/sessions?' + query),
      this.remote.sessions(),
    ])
    ensure(result.machineId === id && Array.isArray(result.sessions), '设备返回的历史来源不匹配', 502)
    const existing = new Map<string, { id: string; active: boolean }>()
    for (const s of sessions) {
      if (
        s.nativeId &&
        s.machine === id &&
        s.agent === agent &&
        s.directory === directory &&
        (s.active || !existing.has(s.nativeId))
      )
        existing.set(s.nativeId, { id: s.id, active: s.active })
    }
    const rows: NativeEntry[] = []
    for (const r of result.sessions) {
      if (r.cwd !== directory || !identifier.safeParse(r.id).success || !Number.isFinite(r.modifiedAt))
        continue
      // OpenCode ACP model probes can leave untitled sessions with no conversation.
      if (
        agent === 'opencode' &&
        !r.title?.trim() &&
        !r.lastUserMessage?.trim() &&
        !r.messageCount &&
        !existing.has(r.id)
      )
        continue
      rows.push({
        id: r.id,
        title: r.title?.trim().slice(0, 120) || '未命名会话',
        preview: r.lastUserMessage?.trim().slice(0, 280) || '',
        modified: r.modifiedAt,
        count: r.messageCount,
        existing: existing.get(r.id),
      })
    }
    return rows.sort((a, b) => b.modified - a.modified)
  }

  import(input: ImportRequest) {
    const key = JSON.stringify([input.id, input.directory, input.agent, input.nativeId])
    const current = this.pending.get(key)
    if (current) return current
    const request = this.sync(input).finally(() => this.pending.delete(key))
    this.pending.set(key, request)
    return request
  }

  private async sync(input: ImportRequest): Promise<Imported> {
    const { id, agent, directory, nativeId } = input
    const entry = (await this.list(input)).find((r) => r.id === nativeId)
    ensure(entry, '当前项目中未找到此原生会话，请刷新列表', 404)
    if (entry.existing?.active) return { id: entry.existing.id, action: 'opened' }
    // Omitting launch options preserves settings on re-import. Import never spawns a process.
    const payload = { machineId: id, cwd: directory, sessionIds: [nativeId] }
    const row = await this.transfer(input, payload, !!entry.existing)
    const session = this.remote.summary(await this.remote.session(row.id))
    ensure(
      session.id === row.id &&
        session.machine === id &&
        session.agent === agent &&
        session.directory === directory &&
        session.nativeId === nativeId,
      '导入来源与目标会话不匹配，请核对设备和项目',
      409,
    )
    return row
  }

  private async transfer(
    { id, agent, nativeId }: ImportRequest,
    payload: object,
    existing: boolean,
  ): Promise<Imported> {
    const field = this.remote.sessionIdField
    if (agent === 'codex') {
      const data = await this.remote.get<{
        sessionIds: string[]
        [field: string]: unknown
        syncedCount: number
      }>('codex/sync-session', payload)
      const ids = data[field + 's']
      const sid: unknown = Array.isArray(ids) && ids.length === 1 ? ids[0] : undefined
      ensure(
        data.syncedCount === 1 &&
          data.sessionIds?.[0] === nativeId &&
          typeof sid === 'string' &&
          identifier.safeParse(sid).success,
        '无法核对 Codex 同步结果，请刷新列表',
        502,
      )
      return { id: sid, action: existing ? 'updated' : 'created' }
    }
    const result = await this.remote.get<{
      machineId: string
      results: {
        sessionId: string
        [field: string]: unknown
        action: Imported['action']
        error?: { code?: string }
      }[]
    }>(agent + '/import-sessions', payload)
    const row = result.results?.[0]
    if (row?.error) throw importProblem(row.error.code)
    const sid = row?.[field]
    ensure(
      result.machineId === id &&
        row?.sessionId === nativeId &&
        typeof sid === 'string' &&
        identifier.safeParse(sid).success,
      '无法核对导入结果，请刷新列表',
      502,
    )
    return { id: sid, action: row.action }
  }
}
