import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { TurnUsage, Result } from '../shared.ts'
import { Problem } from './hub.ts'
import { credential } from './runtime/steps.ts'

type Attempt = {
  scope: string
  job: string
  session: string
  source: string
  model?: string
  agent: string
  retry?: number
  origin?: string
}
type Budget = { daily: number; tokens: number; usd: number; burst: number; paused: boolean }
const defaults: Budget = { daily: 0, tokens: 0, usd: 0, burst: 0, paused: false }
function midnight(month = false) {
  const d = new Date()
  if (month) d.setDate(1)
  return d.setHours(0, 0, 0, 0)
}
const valid = (v?: number) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null)
const modelName = (v?: string) =>
  v && !credential.test(v) && /^[\w./:+@\[\]-]{1,160}$/.test(v) ? v : '默认'

// One record per Egri invocation. An upstream HTTP attempt is not directly observable.
export class Ledger {
  onChange?:()=>void
  private db: DatabaseSync
  constructor(db: DatabaseSync) {
    this.db = db
    db.exec(`CREATE TABLE IF NOT EXISTS calls(
   id TEXT PRIMARY KEY, job TEXT, session TEXT, scope TEXT, source TEXT, agent TEXT, model TEXT,
   started INTEGER, ended INTEGER, state TEXT, retry INTEGER, origin TEXT,
   input INTEGER, output INTEGER, cached INTEGER, written INTEGER, usd REAL, retries INTEGER, reason TEXT);
   CREATE INDEX IF NOT EXISTS calls_start ON calls(started);
   CREATE INDEX IF NOT EXISTS calls_scope ON calls(scope, started);
   CREATE INDEX IF NOT EXISTS calls_job ON calls(job);
   CREATE TABLE IF NOT EXISTS call_limits(scope TEXT PRIMARY KEY, json TEXT, alert TEXT, stamp INTEGER);
   UPDATE calls SET state='interrupted', ended=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE state='running';`)
  }
  budget(scope: string): Budget {
    const row = this.db.prepare('SELECT json FROM call_limits WHERE scope=?').get(scope)
    return row ? JSON.parse(String(row.json)) : defaults
  }
  configure(scope: string, budget: Budget) {
    this.db
      .prepare('INSERT OR REPLACE INTO call_limits(scope,json) VALUES(?,?)')
      .run(scope, JSON.stringify(budget))
  }
  private totals(since: number, scope: string, source = '', model = '', session = '') {
    return this.db
      .prepare(
        `SELECT count(*) n,coalesce(sum(input),0) input,coalesce(sum(output),0) output,
    coalesce(sum(cached),0) cached,coalesce(sum(written),0) written,
    count(cached) cacheReports,count(input+output) measured,count(usd) priced,coalesce(sum(usd),0) usd,
    count(*) FILTER(WHERE state='running') running FROM calls WHERE started>=?
    AND (?='*' OR scope=?) AND (?='' OR source=?) AND (?='' OR model=?) AND (?='' OR session=?)`,
      )
      .get(since, scope, scope, source, source, model, model, session, session) as Record<string, number>
  }
  private check(scope: string, requested = 1) {
    const p = this.budget(scope)
    if (!Object.values(p).some(Boolean)) return
    const t = this.totals(midnight(), scope)
    const reason = p.paused
      ? '已暂停调用'
      : p.daily && t.n + requested > p.daily
        ? '已达每日调用上限'
        : p.burst && this.totals(Date.now() - 60000, scope).n + requested > p.burst
          ? '一分钟内调用过多'
          : (p.tokens || p.usd) && (t.running || requested > 1)
            ? requested > 1
              ? '严格用量预算不允许并行调用'
              : '启用用量预算后请等待上一任务完成'
            : p.tokens && (t.measured < t.n || t.input + t.output >= p.tokens)
              ? 'Token 用量缺失或超过预算'
              : p.usd && (t.priced < t.n || t.usd >= p.usd)
                ? '费用未知或超过预算'
                : ''
    if (reason) {
      this.db.prepare('UPDATE call_limits SET alert=?,stamp=? WHERE scope=?').run(reason, Date.now(), scope)
      throw new Problem('调用保护 · ' + reason, 429)
    }
  }
  authorizeParallel(scope: string, count: number) {
    if (!Number.isInteger(count) || count < 2) throw Error('调用数量无效')
    this.check('*', count)
    this.check(scope, count)
  }
  authorize(scope: string) {
    this.check('*')
    this.check(scope)
  }
  start(a: Attempt) {
    this.authorize(a.scope)
    const id = randomUUID()
    this.db
      .prepare(
        `INSERT INTO calls(id,job,session,scope,source,agent,model,started,state,retry,origin)
   VALUES(?,?,?,?,?,?,?,?,'running',?,?)`,
      )
      .run(
        id,
        a.job,
        a.session,
        a.scope,
        a.source,
        a.agent,
        modelName(a.model),
        Date.now(),
        a.retry ?? 0,
        a.origin ?? null,
      )
    return id
  }
  finish(job: string, state: string, u?: TurnUsage, reason?: string) {
    const reportedModel = u?.claudeModel?.id ?? u?.pluginModel
    this.db
      .prepare(
        `UPDATE calls SET state=?,ended=?,input=?,output=?,cached=?,written=?,usd=?,retries=?,reason=?,model=coalesce(?,model)
    WHERE job=? AND state='running'`,
      )
      .run(
        state,
        Date.now(),
        valid(u?.input),
        valid(u?.output),
        valid(u?.cacheRead),
        valid(u?.cacheWrite),
        u?.usd && Number.isFinite(u.usd) && u.usd > 0 ? u.usd : null,
        valid(u?.retries),
        reason ?? null,
        reportedModel ? modelName(reportedModel) : null,
        job,
      )
    this.onChange?.()
  }
  async track(a: Attempt, signal: AbortSignal, fn: () => Promise<Result>) {
    signal.throwIfAborted()
    this.start(a)
    let result: Result | undefined
    try {
      result = await fn()
      return result
    } finally {
      this.finish(
        a.job,
        signal.aborted ? 'interrupted' : !result || result.error ? 'failed' : 'done',
        result?.usage,
        result?.failure,
      )
    }
  }
  report(scope: string, source = '', model = '', session = '') {
    const rows = this.db
      .prepare(
        `SELECT * FROM calls WHERE (?='*' OR scope=?) AND (?='' OR source=?)
    AND (?='' OR model=?) AND (?='' OR session=?) ORDER BY state='running' DESC,started DESC,rowid DESC LIMIT 100`,
      )
      .all(scope, scope, source, source, model, model, session, session)
    return {
      today: this.totals(midnight(), scope, source, model, session),
      month: this.totals(midnight(true), scope, source, model, session),
      rows,
      limits: this.budget(scope),
      alerts: this.db
        .prepare('SELECT scope,alert,stamp FROM call_limits WHERE alert IS NOT NULL ORDER BY stamp DESC')
        .all(),
      models: this.db
        .prepare('SELECT DISTINCT model FROM calls WHERE started>=? ORDER BY model')
        .all(midnight(true))
        .map((r) => r.model),
    }
  }
}
