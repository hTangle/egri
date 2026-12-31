import { createHash } from 'node:crypto'
import { dirname, join, relative, resolve } from 'node:path'
import { realpathSync, statSync, constants, openSync, closeSync, readFileSync, fstatSync } from 'node:fs'
import { hash, type Store } from '../store.ts'
import { ensure } from '../hub.ts'
import { inspectFiles, visiblePath } from './repository.ts'
import { obj, str } from './protocol.ts'
import type { Session } from './history/index.ts'
import type { Checkpoint } from './turn-outcome.ts'
import type { RemoteMessage, ToolStep } from '../../shared.ts'

// Kept only inside the private checkpoint. Neither the login ticket nor its DB key is saved.
export type ResumeGrant = {
  owner: string
  scope: string
  pid?: number
  shutdown?: boolean
  nativeId?: string
  stopped?: boolean
  files?: Record<string, string>
}
export type Continuation = {
  point: Checkpoint
  trigger: 'restart' | 'exit'
  receipts: Set<string>
  directory: string
  verifyEdits: () => void
  completed: number
}
export const unsafe = '现场或授权无法确认，已暂停自动续接。请先核对执行步骤。'
export const duplicate = '已拦截与完成记录重复的操作，未再次执行。请核对工作区。'

function stamp(file: string) {
  try {
    const s = statSync(file, { bigint: true })
    return [s.dev, s.ino, s.isDirectory() ? 0 : s.mtimeNs].map(String)
  } catch {
    return null
  }
}

function scope(s: Session, file: string) {
  return hash(
    JSON.stringify([
      s.id,
      s.directory,
      stamp(s.directory),
      file,
      stamp(file),
      s.agent,
      s.permission,
      s.model,
      s.effort,
      s.compactModel,
      s.codexGatewayModel,
      ...[
        '.git/HEAD',
        '.claude/settings.json',
        '.claude/settings.local.json',
        '.mcp.json',
        '.codex/config.toml',
        'opencode.json',
        'opencode.jsonc',
      ].map((p) => stamp(join(s.directory, p))),
    ]),
  )
}

export function grant(s: Session, file: string, ticket: string, turn: string): ResumeGrant {
  return { owner: hash(ticket + turn), scope: scope(s, file), nativeId: s.nativeId }
}

export function verifyOwner(store: Store, s: Session, file: string, point: Checkpoint) {
  const prior = point.grant
  ensure(
    prior && prior.scope === scope(s, file) && prior.nativeId === s.nativeId && !prior.stopped,
    unsafe,
    409,
  )
  const admin = store.accounts.get('admin')
  ensure(
    admin?.enabled &&
      admin.role === 'admin' &&
      store.db
        .prepare("SELECT token FROM tickets WHERE uid='admin' AND expires>?")
        .all(Date.now())
        .some((row) => hash(String(row.token) + point.turn) === prior.owner),
    unsafe,
    403,
  )
}

function command(dir: string, name: string, input: unknown) {
  const data = obj(input)
  const value = str(data.command) || (typeof input === 'string' ? input : '')
  if (value && /bash|shell|execute|command/i.test(name)) {
    const text = value.trim().replace(/;\s*$/, '')
    const wrapper = /^(?:\/[^ "']*\/)?(?:ba|z)?sh\s+-(?:l?c|cl)\s+(['"])([\s\S]*)\1$/.exec(text)
    return hash('shell:' + (wrapper?.[2] ?? text).trim())
  }
  if (/edit|write|文件变更|patch/i.test(name)) {
    const target = str(data.file_path) || str(data.filePath) || str(data.path)
    return hash(
      'edit:' +
        JSON.stringify([
          target ? resolve(dir, target) : null,
          data.old_string ?? data.oldString,
          data.new_string ?? data.newString,
          data.content,
          data.changes ?? (Array.isArray(input) ? input : undefined),
        ]),
    )
  }
}

function parsed(step: ToolStep) {
  if (!step.input) return step.command ? { command: step.command } : undefined
  try {
    return JSON.parse(step.input)
  } catch {
    return step.input
  }
}

export function duplicateAction(c: Continuation, name: string, input: unknown) {
  const key = command(c.directory, name, input)
  if (!key) return false
  if (c.receipts.has(key)) return true
  c.receipts.add(key)
  return false
}

// Inspect only the target of an observed editor receipt. Never follow a link or store the file body.
function fileDigest(dir: string, path: string) {
  const target = resolve(dir, path)
  if (!visiblePath(relative(dir, target)) || realpathSync(dirname(target)) !== dirname(target))
    throw Error(unsafe)
  const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const s = fstatSync(fd)
    if (!s.isFile() || s.nlink !== 1 || s.size > 4 * 1024 * 1024) throw Error(unsafe)
    return createHash('sha256').update(readFileSync(fd)).digest('hex')
  } finally {
    closeSync(fd)
  }
}

export function editReceipt(dir: string, grant: ResumeGrant, m: RemoteMessage) {
  const step = m.step
  if (step?.status !== 'completed' || !/^(edit|write|multiedit)$/i.test(step.name)) return false
  const args = obj(parsed(step))
  const path = str(args.file_path) || str(args.filePath) || str(args.path)
  try {
    const key = hash(resolve(dir, path))
    const files = (grant.files ??= {})
    files[key] = fileDigest(dir, path)
  } catch {
    grant.stopped = true
  }
  return true
}

export function examine(
  store: Store,
  s: Session,
  point: Checkpoint,
  trigger: Continuation['trigger'],
): Continuation {
  const { grant } = point
  ensure(
    grant &&
      !grant.stopped &&
      !point.approvals &&
      !point.questions &&
      !point.background &&
      !point.manual &&
      !point.executing &&
      !s.compaction &&
      s.nativeId &&
      s.active &&
      !s.archived &&
      !s.imported,
    unsafe,
    409,
  )
  if (grant.pid !== undefined) {
    ensure(Number.isSafeInteger(grant.pid) && grant.pid > 1, unsafe, 409)
    try {
      process.kill(process.platform === 'win32' ? grant.pid : -grant.pid, 0)
      throw Error(unsafe)
    } catch (e) {
      ensure((e as NodeJS.ErrnoException).code === 'ESRCH', unsafe, 409)
    }
  }
  const db = store.db
  const from = db
    .prepare(
      "SELECT seq FROM runtime_messages WHERE session=? AND json_extract(json,'$.id')=? AND json_extract(json,'$.role')='user'",
    )
    .get(s.id, point.turn)
  ensure(
    from && !db.prepare('SELECT 1 FROM calls WHERE session=? AND origin=?').get(s.id, point.turn),
    unsafe,
    409,
  )
  const audits = db
    .prepare('SELECT request,result,origin,source FROM runtime_approval_audit WHERE session=? AND turn=?')
    .all(s.id, point.turn)
  const receipts = new Set<string>()
  let completed = 0
  const allowed = new Set<string>()
  let last = ''
  const touched = new Map<string, string>()
  for (const row of db
    .prepare('SELECT json FROM runtime_messages WHERE session=? AND seq>? ORDER BY seq')
    .iterate(s.id, from.seq)) {
    const m = JSON.parse(String(row.json)) as RemoteMessage
    last = m.role
    if (m.role === 'agent') continue
    const step = m.step
    ensure(step && step.status === 'completed' && !step.child && !step.exitCode, unsafe, 409)
    if (step.audit) {
      ensure(step.audit.result === 'allowed' && step.audit.source === 'web', unsafe, 409)
      allowed.add(step.audit.request)
    }
    ensure(!/^mcp(?:__| · )/i.test(step.name), unsafe, 409)
    const input = parsed(step)
    ensure(!obj(input).run_in_background && !obj(input).runInBackground, unsafe, 409)
    const key = command(s.directory, step.name, input)
    if (key)
      ensure(!step.input?.includes('… 已截断') && step.input !== '[内容可能含凭据，已隐藏]', unsafe, 409)
    if (key) receipts.add(key)
    if (/^(edit|write|multiedit)$/i.test(step.name)) {
      const args = obj(input)
      const path = str(args.file_path) || str(args.filePath) || str(args.path)
      touched.set(hash(resolve(s.directory, path)), path)
    }
    if (/bash|shell|execute|command/i.test(step.name))
      ensure(key && !!step.command && !step.command.includes('… 已截断'), unsafe, 409)
    completed++
  }
  ensure(
    last === 'tool' &&
      completed > 0 &&
      audits.length === allowed.size &&
      audits.every(
        (a) =>
          allowed.has(String(a.request)) &&
          a.result === 'allowed' &&
          a.origin === 'web' &&
          a.source === 'web',
      ),
    unsafe,
    409,
  )
  const verifyEdits = () => {
    for (const [key, path] of touched)
      ensure(grant.files?.[key] === fileDigest(s.directory, path), unsafe, 409)
  }
  return { point, trigger, receipts, completed, directory: s.directory, verifyEdits }
}

export async function continuationPrompt(s: Session, c: Continuation) {
  const view = await inspectFiles(s.directory, { kind: 'git', path: '.' })
  ensure(!view.repositories?.some((item) => item.unavailable), unsafe, 409)
  const changes = view.diffs?.length ?? 0
  return [
    'Egri 已核对执行记录。上轮因' +
      (c.trigger === 'restart' ? '服务重启' : '执行器退出') +
      '中断，请续接原会话最后一项未完成的用户任务。',
    '已确认 ' +
      c.completed +
      ' 个工具步骤完成。工作区当前有 ' +
      changes +
      ' 条已跟踪的 Git 差异记录（不含未跟踪文件）。',
    '先根据原生历史和已有结果核实进度，需要查文件时优先用 Read、Glob 或 Grep，不使用 Bash 做额外探测。禁止重做已完成的操作、重跑原任务或改写命令规避审批。只处理剩余部分；若已经完成，直接总结。',
    '不确定操作是否成功、存在外部副作用或缺少原始需求时，停止并向用户说明。旧审批已失效，后续变更必须重新申请。不要调用后台任务。',
  ].join('\n')
}
