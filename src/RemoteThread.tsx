import { dateLocale, tr } from './i18n.ts'
import { useReturnPosition } from './workspace-update.ts'
import { replyChecklist } from './reply-checklist.ts'
import { PageState } from './PageState.tsx'
import { SessionJobs } from './RunningTasks.tsx'
import { DeadlineStatus, ActivitySummary } from './RunProgress.tsx'
import { TurnReport, Outcome, recoveryDraft } from './TurnReport.tsx'
import { Extensions, encodeDocument } from './Extensions.tsx'
import { brand, attachmentBytes } from '../shared.ts'
import { WorkspaceTools, TextAttachment } from './WorkspaceTools.tsx'
import { TurnFiles } from './TurnFiles.tsx'
import { useAttachments } from './Pictures.tsx'
import { manualCompact, picturePrompt, runtimePermissionLabel } from '../shared.ts'
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import {
  ArrowUp,
  ArrowUpRight,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  CircleDashed,
  Clock,
  Folder,
  GitBranch,
  History,
  LoaderCircle,
  ListPlus,
  ShieldCheck,
  ShieldQuestion,
  Square,
  SquareTerminal,
  SlidersHorizontal,
  X,
} from 'lucide-react'
import type { RemoteDetail, RemoteSession, RemoteApproval, RemoteFiles } from '../shared.ts'
import { agentName, permissions, nativePermissions, remoteEfforts } from '../shared.ts'
import { CopyButton, Dialog, time, useUI } from './ui.tsx'
import type { Modal } from './ui.tsx'
import { FileIcon, Text } from './Chat.tsx'
import { AgentIcon } from './Inbox.tsx'
import { useInputHistory } from './useInputHistory.ts'
import { ThreadBar, SyncStatus, useDraft, UserText } from './ThreadUI.tsx'
import type { PanelProps } from './ThreadUI.tsx'
import { ExecutionSteps, activityRows } from './ExecutionSteps.tsx'
import { CompactStatus, LiveProgress, singleReply } from './RunProgress.tsx'
import { UsageBar } from './UsageBar.tsx'
import { PreviewDivider } from './PreviewDivider.tsx'
import { QuestionCard } from './QuestionCard.tsx'
import { ModelMenu } from './ModelOptions.tsx'
import { FollowUps } from './FollowUps.tsx'
import { projectName, sessionTitle, machineName } from './sessions.ts'
import { errorMessage, useRemoteDetail, useSessionCatalog } from './remote.ts'
import { effortName, Settings, Sync, Files, changeOption } from './RemoteTools.tsx'
import { rememberLaunch } from './launch-preferences.ts'
import type { Invoke, Controls } from './RemoteTools.tsx'
import type { FileLink } from './project-links.ts'

const ProjectDocument = lazy(() => import('./ProjectDocument.tsx'))

type Tool = Extract<Modal, { type: 'remote' }>
type ShowTool = (
  view: Tool['view'] | 'files' | 'git',
  path?: string,
  staged?: boolean,
  repository?: string,
) => void
const label = {
  get extensions() {
    return tr('会话扩展')
  },
  get workspace() {
    return tr('开发工具')
  },
  get snapshots() {
    return tr('按轮查看与恢复')
  },
  get settings() {
    return tr('会话设置')
  },
  get sync() {
    return tr('同步会话')
  },
}

function approvalFields(a: RemoteApproval) {
  try {
    const args = JSON.parse(a.args)
    if (
      a.tool === 'ExitPlanMode' &&
      args &&
      typeof args.plan === 'string' &&
      args.plan.trim() &&
      Object.keys(args).every(
        (k) => k === 'plan' || (k === 'planFilePath' && typeof args.planFilePath === 'string'),
      )
    )
      return { text: args.plan as string, cwd: args.planFilePath as string | undefined }
    if (
      args &&
      typeof args.command === 'string' &&
      args.command.trim() &&
      Object.keys(args).every(
        (k) =>
          k === 'command' ||
          (k === 'cwd' && typeof args.cwd === 'string') ||
          (a.tool === 'Bash' &&
            ((k === 'description' && typeof args.description === 'string') ||
              (k === 'timeout' && Number.isSafeInteger(args.timeout)))),
      )
    )
      return {
        text: args.command as string,
        cwd: args.cwd as string | undefined,
        description: args.description as string | undefined,
        timeout: args.timeout as number | undefined,
      }
  } catch {
    /* Interactive requests may be truncated and are handled in the native client. */
  }
  return { text: a.args }
}

function Approval({
  a,
  invoke,
  busy,
  href,
  project,
}: Controls & { a: RemoteApproval; href?: string; project?: string }) {
  const { text, cwd, description, timeout } = approvalFields(a)
  const plan = a.tool === 'ExitPlanMode'
  const [decision, setDecision] = useState<boolean>()
  const [failed, setFailed] = useState(false)
  const locked = useRef(false)
  async function decide(allow: boolean) {
    if (busy || locked.current) return
    locked.current = true
    setFailed(false)
    setDecision(allow)
    if (!(await invoke('decide', { request: a.id, allow }))) {
      locked.current = false
      setDecision(undefined)
      setFailed(true)
    }
  }
  return (
    <div className="review-card" role="region" aria-label={tr('待处理审批')} tabIndex={-1}>
      <div className="review-label">
        <span>
          <ShieldQuestion size={19} />
        </span>
        <strong>
          {plan ? tr('审核执行计划') : a.tool === 'Bash' ? tr('请求执行命令') : tr('请求执行工具')}
        </strong>
        <code>{a.tool}</code>
      </div>
      {description && (
        <p className="request-description" dir="auto">
          {description}
        </p>
      )}
      {a.hint && <small>{a.hint}</small>}
      <div className="command-block">
        <pre dir="ltr" tabIndex={0}>
          {text}
        </pre>
        <CopyButton text={text} />
      </div>
      {timeout != null && (
        <small>
          {tr('命令时限 ·')} {(timeout / 1000).toLocaleString(dateLocale())} {tr('秒')}
        </small>
      )}
      {(cwd || project) && (
        <small>
          <Folder size={14} />
          {cwd || tr('项目目录 · ') + project}
        </small>
      )}
      {failed && <p role="alert">{tr('未确认审批结果，请核对最新状态。未自动重发。')}</p>}
      <div className="review-buttons">
        {a.interactive ? (
          href ? (
            <a className="outside" href={href} target="_blank" rel="noreferrer">
              {tr('在执行端回答此请求')}
              <ArrowUpRight size={15} />
            </a>
          ) : (
            <small>{tr('此请求需要在执行端客户端处理')}</small>
          )
        ) : (
          <>
            <span role="status">
              {decision !== undefined
                ? tr('等待审批回执…')
                : plan
                  ? tr('请先核对计划内容')
                  : tr('授权仅对本次请求生效')}
            </span>
            <button
              className="btn"
              disabled={busy || decision !== undefined}
              onClick={() => void decide(false)}
            >
              <X />
              {plan ? tr('暂不退出') : tr('拒绝')}
            </button>
            <button
              className="btn primary"
              disabled={busy || decision !== undefined}
              onClick={() => void decide(true)}
            >
              <Check />
              {plan ? tr('批准计划并退出') : tr('允许一次')}
            </button>
          </>
        )}
      </div>
    </div>
  )
}

function SessionMRs({ links }: { links: NonNullable<RemoteDetail['mergeRequests']> }) {
  const [expanded, setExpanded] = useState(false)
  const limit = 5
  return (
    <section className="session-mrs">
      <div className="section-title">
        <h4>{tr('合并请求')}</h4>
        <span className="count" title={tr('按会话中最近提及的时间倒序排列')}>
          {tr('最近提及 ·')} {links.length}
        </span>
      </div>
      {(expanded ? links : links.slice(0, limit)).map(({ repo, number, url }) => (
        <a
          className="link"
          key={repo + '!' + number}
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          title={tr('在新窗口打开 MR')}
        >
          <GitBranch size={15} />
          <span>
            {repo} <b>!{number}</b>
          </span>
          <ArrowUpRight size={15} />
        </a>
      ))}
      {links.length > limit && (
        <button className="link" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
          {expanded ? tr('收起') : tr('展开其余 ') + (links.length - limit) + tr(' 个 MR')}
        </button>
      )}
    </section>
  )
}

function todoProgress(todos: RemoteDetail['todos']) {
  return todos.filter((t) => t.status === 'completed').length + '/' + todos.length
}

function todoLabel(status: string, running: boolean) {
  if (status === 'completed') return tr('已完成')
  if (status === 'in_progress') return running ? tr('进行中') : tr('未完成')
  if (status === 'cancelled' || status === 'canceled') return tr('已取消')
  return tr('待处理')
}

function SessionTodos({
  todos,
  running,
  title,
}: {
  todos: RemoteDetail['todos']
  running: boolean
  title: string
}) {
  const [open, setOpen] = useState(true)
  return (
    <section aria-label={title} className="session-plan">
      <h4>
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          {title}
          <span className="count" aria-live="polite">
            {todoProgress(todos)}
          </span>
        </button>
      </h4>
      {open && (
        <ol className="checklist">
          {todos.map((t, i) => {
            const state = t.status === 'in_progress' && !running ? 'incomplete' : t.status
            return (
              <li key={i} data-step={state}>
                {state === 'completed' ? (
                  <i>
                    <Check size={12} strokeWidth={3} />
                  </i>
                ) : state === 'in_progress' ? (
                  <i />
                ) : (
                  <CircleDashed size={17} />
                )}
                <span dir="auto">{t.content}</span>
                <small>{todoLabel(t.status, running)}</small>
              </li>
            )
          })}
        </ol>
      )}
    </section>
  )
}

function Sidebar({
  d,
  checklist,
  git,
  show,
  close,
}: {
  d: RemoteDetail
  checklist: RemoteDetail['todos']
  git?: RemoteFiles
  show: ShowTool
  close: () => void
}) {
  const { data } = useUI()
  const { session: s, todos, tokens } = d
  const branch = git?.text?.match(/^# branch\.head (.+)$/m)?.[1]
  const files = git?.diffs ?? []
  return (
    <aside className="details overview">
      <div className="detail-heading">
        <h4>{tr('会话详情')}</h4>
        <button className="icon" title={tr('关闭详情')} onClick={close}>
          <X size={17} />
        </button>
      </div>
      {s.workNow?.waitingFor && <ActivitySummary key={s.runningTurn} work={s.workNow} />}
      {!!s.workNow?.jobs.length && (
        <SessionJobs key={'jobs/' + s.id} session={s.id} jobs={s.workNow.jobs} />
      )}
      {checklist.length > 0 && (
        <SessionTodos
          key={'todos/' + s.id}
          todos={checklist}
          running={s.thinking}
          title={todos.length ? tr('任务进度') : tr('回复清单')}
        />
      )}
      {!!d.mergeRequests?.length && <SessionMRs key={s.id} links={d.mergeRequests} />}
      {d.isolatedReview ? (
        <section>
          <h4>{tr('临时只读评审')}</h4>
          <p className="muted">
            {s.thinking
              ? tr('固定版本评审中，结束时清理临时仓库。')
              : tr('如需再次评审，请在本人私聊发送 MR 链接。')}
          </p>
        </section>
      ) : (
        <section>
          <div className="section-title">
            <h4>{tr('工作目录')}</h4>
            <button className="link" onClick={() => show('files')}>
              <Folder size={14} />
              {tr('浏览文件')}
            </button>
          </div>
          <div className="location-line" title={s.directory}>
            <div className="directory-path">
              <code dir="auto">{s.directory}</code>
              <CopyButton text={s.directory} />
            </div>
            {branch && (
              <span>
                <GitBranch size={13} />
                {branch}
              </span>
            )}
          </div>
          {data.runtime && (
            <div className="stack runtime-details">
              <h4>{tr('本机直连')}</h4>
              <p className="muted">
                {s.plugin
                  ? s.plugin.profile === 'pi'
                    ? tr(
                        'Pi · 读取免审批。写入、编辑与 Shell 命令需逐次确认。拒绝或中断会停止本轮，已完成的修改会保留。',
                      )
                    : tr('本机 ACP 插件 · 仅转发插件主动请求的审批，无法保证拦截写入。')
                  : s.imported
                    ? tr('已导入 ') + agentName(s) + tr(' 的原生记录，可在会话设置中同步新消息。')
                    : tr('使用 ') + agentName(s) + tr(' 的本机登录和工具配置。')}
              </p>
              <button className="link runtime-config" onClick={() => show('settings')}>
                <span>
                  <small>{tr('模型')}</small>
                  <b>{s.model || tr('默认模型')}</b>
                </span>
                <span>
                  <small>{tr('权限')}</small>
                  <b>{tr(runtimePermissionLabel(s))}</b>
                </span>
              </button>
              {s.nativeId && (
                <small style={{ overflowWrap: 'anywhere' }}>
                  {tr('原生会话 ID ·')} {s.nativeId}
                </small>
              )}
            </div>
          )}
          <div className="section-title changed">
            <h4>
              {tr('文件变更')}
              {git && <small>{files.length}</small>}
            </h4>
            <button className="link" onClick={() => show('git')}>
              {tr('查看 Git')}
              <ChevronRight size={13} />
            </button>
          </div>
          {data.runtime && (
            <button className="link file-tool" onClick={() => show('snapshots')}>
              {tr('按轮查看与恢复')} <ChevronRight size={13} />
            </button>
          )}
          {data.runtime && (
            <button className="link file-tool" onClick={() => show('workspace')}>
              {tr('开发工具')} <ChevronRight size={13} />
            </button>
          )}
          {git?.repositories && (
            <p className="muted">
              {git.repositories.length
                ? tr(
                    '共 {0} 个仓库，{1} 个有变更',
                    git.repositories.length,
                    git.repositories.filter((r) => r.changes).length,
                  )
                : tr('当前目录和一级子目录中没有 Git 仓库')}
              {git.repositories.some((r) => r.unavailable) && tr(' · 部分仓库无法读取')}
            </p>
          )}
          {files.slice(0, 6).map((f) => (
            <button
              className="file"
              title={f.repository ? f.repository + '/' + f.path : f.path}
              key={JSON.stringify([f.repository, f.path, f.staged])}
              onClick={() => show('git', f.path, f.staged, f.repository)}
            >
              <FileIcon path={f.path} />
              <span>
                {f.repository && f.repository + '/'}
                {f.path.split('/').pop()}
              </span>
              {data.runtime && <small>{f.staged ? tr('已暂存') : tr('未暂存')}</small>}
              <span className="stats">
                <b>+{f.added}</b>
                <b>−{f.removed}</b>
              </span>
            </button>
          ))}
          {!files.length && !git?.repositories && (
            <p className="muted">{git ? tr('暂无已跟踪的文件变更') : tr('打开 Git 查看工作区状态')}</p>
          )}
        </section>
      )}
      {!s.plugin && (
        <SyncStatus
          topics={s.topics}
          links={s.links.map((platform) => ({ platform }))}
          manage={() => show('sync')}
        />
      )}
      {tokens && (
        <section className="tokens">
          <div className="section-title">
            <h4>{tr('上下文')}</h4>
            <span>
              {tokens.context.toLocaleString(dateLocale())}
              {tokens.limit > 0 && ' / ' + tokens.limit.toLocaleString(dateLocale())}
            </span>
          </div>
          {tokens.limit > 0 && (
            <progress value={tokens.context} max={tokens.limit} aria-label={tr('上下文用量')} />
          )}
          <p>
            {tr('输入')} {tokens.input.toLocaleString(dateLocale())} <b>·</b> {tr('输出')}{' '}
            {tokens.output.toLocaleString(dateLocale())} tokens
          </p>
        </section>
      )}
    </aside>
  )
}

type Field = 'model' | 'effort' | 'permission' | 'delivery'
const names = {
  get model() {
    return tr('选择模型')
  },
  get effort() {
    return tr('思考强度')
  },
  get permission() {
    return tr('权限模式')
  },
  get delivery() {
    return tr('发送模式')
  },
}
function Composer({
  s,
  busy,
  invoke,
  show,
  draftState,
  messages,
  reviewDraft,
  queue,
  usage,
}: Controls & {
  usage?: RemoteDetail['usage']
  queue?: RemoteDetail['queue']
  s: RemoteSession
  show: ShowTool
  reviewDraft?: RemoteDetail['reviewDraft']
  messages: RemoteDetail['messages']
  draftState: ReturnType<typeof useDraft>
}) {
  const { data, notify, remote } = useUI()
  const [draft, write] = draftState
  const [documents, attach] = useState<File[]>([])
  const { open } = useUI()

  const reported = s.agent === 'claude' ? usage?.claudeModel : undefined
  const canPin =
    reported &&
    reported.requested === s.model &&
    reported.id !== s.model &&
    !/^(default|best|opusplan|opus|sonnet|haiku)(\[1m\])?$/i.test(reported.id)
  const [field, setField] = useState<Field>()
  const { catalog, status } = useSessionCatalog(
    s,
    field === 'model' || field === 'effort',
    remote.api,
    field === 'effort',
  )
  const locked = busy || !!(data.runtime && s.thinking)
  const full = data.runtime && s.permission === 'full-access'
  const effective = s.runningPermission ?? s.permission
  const changed = data.runtime && effective !== s.permission
  const [mode, setMode] = useState('queue')
  const transient =
    data.runtime && !s.feishuAccess && !reviewDraft && !s.thinking && !s.queuedCount && mode === 'queue'
  const [at, date] = useState('')
  const ref = useRef<HTMLDivElement>(null)
  const area = useRef<HTMLTextAreaElement>(null)
  const pictures = useAttachments(s.id, !!data.runtime, area, write, busy)
  const history = useInputHistory(
    () =>
      [
        ...messages.filter((m) => m.role === 'user' && !m.scheduled && !m.scheduleReceipt && !m.live),
        ...(queue?.items ?? []),
      ]
        .filter((m) => !m.source && !m.imageIds?.length && !m.text.includes('\n\n📎 '))
        .map((m) => m.text),
    write,
  )
  const [pictureTopic, sharePictures] = useState<string>()
  useEffect(() => sharePictures(undefined), [pictures.files])
  const levels = remoteEfforts(s.agent, catalog, s.model)
  const supported = (data.runtime ? nativePermissions : permissions)[s.agent]
  const delivery: Record<string, string> = {
    queue: tr('排队'),
    steer: tr('插入指令'),
    ...(!data.demo ? { schedule: tr('定时发送') } : {}),
  }
  const current = { model: s.model, effort: s.effort, permission: s.permission, delivery: mode }
  const choices: Record<Exclude<Field, 'model'>, Record<string, string>> = {
    effort: Object.fromEntries(['', ...levels, s.effort].map((l) => [l, tr(effortName(l))])),
    permission: supported || {},
    delivery,
  }
  useEffect(() => {
    if (!field) return
    function outside(e: Event) {
      if (!ref.current?.contains(e.target as Node)) setField(undefined)
    }
    function escape(e: KeyboardEvent) {
      if (e.key === 'Escape') setField(undefined)
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [field])
  useEffect(() => {
    const el = area.current
    if (el) {
      el.style.height = 'auto'
      el.style.height = el.scrollHeight + 'px'
    }
  }, [draft])
  function select(f: Field, value: string) {
    if (f === 'delivery') setMode(value)
    else if (value !== current[f]) void changeOption(invoke, f, value)
    setField(undefined)
  }
  function button(f: Field, cls: string, icon: ReactNode, value: string) {
    return (
      <button
        className={cls}
        aria-label={names[f] + tr('，当前 ') + value}
        aria-expanded={field === f}
        title={locked && s.thinking ? tr('任务结束后可修改') : names[f] + ' · ' + value}
        onClick={() => {
          setField(field === f ? undefined : f)
        }}
        disabled={locked}
      >
        {icon}
        <span>{value}</span>
        <ChevronDown size={13} />
      </button>
    )
  }
  async function send() {
    if (busy || pictures.sending || (!draft.trim() && !pictures.has && !documents.length)) return
    if (documents.length && !transient) return notify(tr('临时附件只能在未同步的空闲会话立即发送。'))
    if (mode === 'schedule' && (!at || new Date(at).getTime() <= Date.now()))
      return notify(tr('请选择将来的发送时间'))
    if (
      await pictures.submit(async (imageIds) =>
        invoke('send', {
          reviewRevision: reviewDraft?.revision,
          imageIds,
          imageTopic: imageIds && s.feishuAccess?.revision === pictureTopic ? pictureTopic : undefined,
          documents: documents.length
            ? await Promise.all(documents.map((f) => encodeDocument(f, s.id)))
            : undefined,
          text: documents.length
            ? (draft.trim() || tr('请分析所附文件。')) +
              '\n\n📎 ' +
              documents.map((f) => f.name).join(tr('、'))
            : draft.trim()
              ? draft
              : picturePrompt,
          expectedCompactModel:
            data.runtime && manualCompact(s.agent, draft) ? s.compactModel || s.model : undefined,
          zone: data.runtime ? Intl.DateTimeFormat().resolvedOptions().timeZone : undefined,
          fullAccess: full ? true : undefined,
          delivery: mode === 'steer' ? 'steer' : 'queue',
          scheduledAt: mode === 'schedule' ? new Date(at).getTime() : undefined,
        }),
      )
    ) {
      write('')
      attach([])
      sharePictures(undefined)
      setMode('queue')
      date('')
      area.current?.focus()
    }
  }
  const enqueue = data.runtime && (s.thinking || !!queue)
  if (!s.active || s.local)
    return (
      <button
        disabled={busy}
        className="btn primary restore"
        onClick={() => invoke('action', { action: s.active ? 'switch' : 'resume' })}
      >
        {s.active ? tr('切换到远程控制') : tr('恢复会话')}
      </button>
    )
  return (
    <>
      {reviewDraft && (
        <div className="topic-scope">
          <span>
            {(reviewDraft.personal ? tr('交接草稿') : tr('群写入草稿')) +
              (draft === reviewDraft.text ? tr(' · 已保存在本机，尚未执行') : tr(' · 修改尚未保存'))}
          </span>
          {draft !== reviewDraft.text && (
            <button
              type="button"
              className="link"
              disabled={busy || pictures.sending || !draft.trim()}
              onClick={() => invoke('reviewDraft', { revision: reviewDraft.revision, text: draft })}
            >
              {tr('保存修改')}
            </button>
          )}
          <button
            type="button"
            className="link"
            disabled={busy || pictures.sending}
            onClick={() => {
              if (
                confirm(
                  reviewDraft.personal ? tr('确认丢弃这份交接草稿？') : tr('确认丢弃这份群写入草稿？'),
                )
              )
                void invoke('reviewDraft', { revision: reviewDraft.revision })
            }}
          >
            {tr('丢弃草稿')}
          </button>
        </div>
      )}
      {queue && data.runtime && <FollowUps queue={queue} session={s} busy={busy} invoke={invoke} />}
      {changed && (
        <div className="topic-scope" role="status">
          <ShieldCheck size={14} />
          {tr('本轮')}
          {tr(runtimePermissionLabel(s))} {tr('· 下轮设置为')}
          {tr(supported?.[s.permission] || s.permission)}
        </div>
      )}
      {!changed && full && s.feishuAccess && (
        <button className="topic-scope" type="button" onClick={() => show('sync')}>
          <ShieldCheck size={14} />
          <span>
            {s.feishuAccess.full
              ? tr('网页和飞书话题均已开启 Full Access')
              : tr('网页 Full Access · 飞书话题默认审批')}
          </span>
          <strong>{s.feishuAccess.full ? tr('管理权限') : tr('设置飞书权限')}</strong>
          <ChevronRight size={13} />
        </button>
      )}
      <div
        className="composer"
        data-update-blocked={busy || pictures.sending || documents.length > 0 || mode !== 'queue'}
        {...pictures.events}
      >
        {pictures.preview}
        {!!documents.length && (
          <div className="file-chips">
            {documents.map((f) => (
              <button
                key={f.name}
                disabled={busy || pictures.sending}
                onClick={() => attach(documents.filter((v) => v !== f))}
                title={tr('移除文件')}
              >
                {f.name} · {Math.ceil(f.size / 1024)} KiB ×
              </button>
            ))}
            <small>{tr('发送后仅本轮可读取，内容可能交给模型。请勿上传凭据。')}</small>
          </div>
        )}
        {pictures.has && s.feishuAccess && (
          <label className="check image-topic">
            <input
              type="checkbox"
              disabled={busy || pictures.sending}
              checked={pictureTopic === s.feishuAccess.revision}
              onChange={(e) => sharePictures(e.target.checked ? s.feishuAccess?.revision : undefined)}
            />
            {tr('本条图片也同步到本人飞书话题')}
          </label>
        )}
        {data.runtime && !s.plugin && !reviewDraft && draft.trim() === '/' && (
          <button className="link" onClick={() => open({ type: 'remote', view: 'extensions', id: s.id })}>
            {tr('选择技能、MCP 或命令')}
          </button>
        )}
        <textarea
          ref={area}
          rows={1}
          placeholder={tr('给 {0} 发送消息…', agentName(s))}
          value={draft}
          maxLength={32000}
          readOnly={busy || pictures.sending}
          onBlur={history.reset}
          onChange={(e) => {
            history.reset()
            write(e.target.value)
          }}
          onKeyDown={(e) => {
            if (!reviewDraft && !pictures.has && !documents.length && history.navigate(e)) return
            if (
              e.key === 'Enter' &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing &&
              !matchMedia('(pointer: coarse)').matches &&
              mode !== 'schedule'
            ) {
              e.preventDefault()
              void send()
            }
          }}
        />
        {mode === 'schedule' && (
          <input
            type="datetime-local"
            aria-label={tr('发送时间')}
            value={at}
            onChange={(e) => date(e.target.value)}
          />
        )}
        <div className="compose-bar">
          {pictures.picker}
          {data.runtime && !reviewDraft && (
            <TextAttachment
              key={s.id}
              disabled={busy || pictures.sending}
              file={(f) => {
                if (!transient) return notify(tr('临时附件仅支持空闲、未同步的开发会话立即发送。'))
                if (
                  documents.length >= 8 ||
                  !f.size ||
                  documents.reduce((n, x) => n + x.size, f.size) > attachmentBytes
                )
                  return notify(tr('最多 8 个非空附件，合计 12 MiB'))
                if (documents.some((d) => d.name.toLowerCase() === f.name.toLowerCase()))
                  return notify(tr('已添加同名文件'))
                attach([...documents, f])
              }}
              insert={(t) => write((old) => old + t)}
            />
          )}
          {data.runtime && !s.plugin && !reviewDraft && (
            <button
              className="text-attach"
              title={tr('技能、MCP 与命令')}
              onClick={() => open({ type: 'remote', view: 'extensions', id: s.id })}
            >
              /
            </button>
          )}
          <div className="separator" />
          <div className={data.runtime ? 'run-controls native-controls' : 'run-controls'} ref={ref}>
            {s.agent !== 'dsh' &&
              button(
                'model',
                'run-model',
                <AgentIcon agent={s.agent} size={16} />,
                s.model.replace(/^gpt-/, 'GPT-') || tr('默认模型'),
              )}
            {!['dsh', 'cursor'].includes(s.agent) &&
              !s.plugin &&
              !(data.runtime && s.agent === 'opencode') &&
              button('effort', 'run-effort', <Brain size={15} />, tr(effortName(s.effort)))}
            {supported &&
              button(
                'permission',
                data.runtime && effective === 'full-access' ? 'run-mode full-access' : 'run-mode',
                <ShieldCheck size={15} />,
                data.runtime
                  ? tr(runtimePermissionLabel(s))
                  : tr(supported[s.permission] || s.permission || '默认审批'),
              )}
            <button
              className="run-settings"
              title={tr('会话设置')}
              aria-label={tr('会话设置')}
              onClick={() => show('settings')}
            >
              <SlidersHorizontal size={16} />
            </button>
            {!data.runtime &&
              button(
                'delivery',
                'run-delivery',
                mode === 'schedule' ? <Clock size={15} /> : null,
                delivery[mode],
              )}
            {field && (
              <div className={'run-popup ' + field} role="group" aria-label={names[field]}>
                <div className="run-popup-head">
                  {names[field]}
                  <span>{agentName(s)}</span>
                </div>
                {field === 'model' && data.runtime && (
                  <div className="model-scope">
                    <span>
                      {tr('仅限当前会话 ·')} {s.model ? tr('下一轮生效') : tr('默认模型跟随 CLI')}
                    </span>
                    {reported && (
                      <div>
                        {tr('上轮 CLI 报告')}
                        <code title={reported.id}>{reported.id}</code>
                        {canPin && (
                          <button
                            type="button"
                            className="link"
                            disabled={locked}
                            title={tr('仅在此会话中使用上轮的模型 ID，切换后重置思考强度')}
                            onClick={() => select('model', reported.id)}
                          >
                            {tr('固定此 ID')}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
                {(field === 'model' || field === 'effort') && status && (
                  <small role="status">{status}</small>
                )}
                {field === 'effort' && !status && !levels.length && (
                  <small>{tr('当前模型未提供可选强度')}</small>
                )}
                {field === 'permission' && data.runtime && (
                  <small className="mode-hint">
                    {s.agent === 'opencode'
                      ? tr('Build 和 Plan 为 OpenCode 工作模式，工具仍受本机规则约束。')
                      : s.agent === 'claude'
                        ? tr('Full Access 下不会自动进入计划模式。输入 /plan 加任务可仅本轮使用计划模式。')
                        : tr('仅对当前开发会话生效。')}
                  </small>
                )}
                {field === 'model' ? (
                  <ModelMenu
                    catalog={catalog}
                    selected={s.model}
                    allowCustom={!!data.runtime}
                    locked={locked}
                    select={(id) => select('model', id)}
                  />
                ) : (
                  <div className="run-items">
                    {Object.entries(choices[field]).map(([v, text]) => (
                      <button
                        key={v}
                        disabled={locked || (v === 'full-access' && !!queue)}
                        className={v === 'full-access' ? 'full-access' : undefined}
                        onClick={() => select(field, v)}
                        aria-pressed={v === current[field]}
                      >
                        <span>
                          {tr(text)}
                          {field === 'effort' && v && <em> {v}</em>}
                          {v === 'full-access' && (
                            <small>
                              {queue && !full
                                ? tr('请先处理完队列中的消息')
                                : s.agent === 'codex'
                                  ? tr('取消沙箱及命令审批，可访问项目外文件')
                                  : tr('跳过常规工具审批，可修改文件和执行命令')}
                            </small>
                          )}
                        </span>
                        {v === current[field] && <Check size={15} />}
                      </button>
                    ))}
                  </div>
                )}
                {field !== 'delivery' && (
                  <div className="run-popup-foot">
                    <button
                      onClick={() => {
                        setField(undefined)
                        show('settings')
                      }}
                    >
                      <SlidersHorizontal size={14} />
                      {field === 'model' ? tr('自定义模型 ID') : tr('会话设置')}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
          {s.thinking && (
            <button
              className="icon"
              title={tr('中断任务')}
              disabled={busy}
              onClick={() => invoke('action', { action: 'abort' })}
            >
              <Square size={15} />
            </button>
          )}
          <button
            className={'submit' + (enqueue ? ' enqueue' : '')}
            title={enqueue ? tr('加入队列') : tr('发送')}
            disabled={busy || pictures.sending || (!draft.trim() && !pictures.has && !documents.length)}
            onClick={send}
          >
            {enqueue ? (
              <>
                <ListPlus size={17} />
                {tr('排队')}
              </>
            ) : (
              <ArrowUp size={20} />
            )}
          </button>
        </div>
      </div>
      {usage ? (
        <UsageBar usage={usage} live={s.thinking} />
      ) : (
        <div className="compose-hint">
          {enqueue ? (
            queue?.paused ? (
              tr('队列已暂停，继续后按执行时的会话设置处理')
            ) : (
              tr('Enter 加入队列 · 当前任务结束后自动续接')
            )
          ) : (
            <>
              {tr('Enter 发送')} <span>·</span> {tr('Shift + Enter 换行')}
            </>
          )}
        </div>
      )}
    </>
  )
}

export default function RemoteThread({
  id,
  menu,
  detail,
  showDetail,
  modal,
}: PanelProps & { id: string; modal?: Tool }) {
  const { remote, selectRemote, open, notify, data, returnView } = useUI()
  const [legacyUsage, setLegacyUsage] = useState<RemoteDetail['usage']>()
  const [git, setGit] = useState<RemoteFiles>()
  const [busy, setBusy] = useState(false)
  const [version, reload] = useState(0)
  const {
    detail: d,
    error,
    older,
    loading,
    read,
    pause,
    polling,
    network,
  } = useRemoteDetail(id, data.demo, version, remote.api)
  const last = d?.messages.at(-1)
  const finalReply =
    !d?.todos.length &&
    !d?.session.thinking &&
    last?.role === 'agent' &&
    !last.live &&
    !last.scheduleReceipt
      ? last.text
      : ''
  const checkboxes = useMemo(() => replyChecklist(finalReply), [finalReply])
  const checklist = d?.todos.length ? d.todos : checkboxes
  const list = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const [awayFromRequest, setAwayFromRequest] = useState(false)
  const firstRequest = d?.approvals[0]?.id
  useEffect(() => {
    const stream = list.current
    const card = stream?.querySelector('.question-card,.review-card')
    if (!firstRequest || !stream || !card) {
      setAwayFromRequest(false)
      return
    }
    const observer = new IntersectionObserver(([entry]) => setAwayFromRequest(!entry.isIntersecting), {
      root: stream,
    })
    observer.observe(card)
    return () => observer.disconnect()
  }, [firstRequest])
  const [showHistory, setShowHistory] = useState(false)
  function viewAll() {
    follow.current = false
    setShowHistory(true)
    if (list.current) list.current.scrollTop = 0
    void older(true).catch((e) => notify(errorMessage(e)))
  }
  useLayoutEffect(() => {
    if (showHistory && !loading && list.current) list.current.scrollTop = 0
  }, [showHistory, loading])
  const alive = useRef(true)
  const web = data.bridge?.web
  const href = web ? web + '/sessions/' + encodeURIComponent(id) : undefined
  function insertExtension(t: string) {
    draftState[1]((old) => t + ' ' + (old.trim() === '/' ? '' : old))
  }
  const draftState = useDraft(
    d?.reviewDraft ? 'review/' + d.reviewDraft.revision : 'remote/' + id,
    d?.reviewDraft?.text,
  )
  const [side, inspect] = useState<{
    view: 'files' | 'git'
    path?: string
    staged?: boolean
    repository?: string
  }>()
  const [documents, setDocuments] = useState<FileLink[]>([])
  const documentLink = data.runtime ? documents.at(-1) : undefined
  const preview = useCallback((link: FileLink) => setDocuments([link]), [])
  function closePreview() {
    setDocuments([])
    showDetail(false)
  }
  const followDocument = useCallback((link: FileLink) => {
    setDocuments((stack) => [...stack, link])
  }, [])
  const show: ShowTool = (view, path, staged, repository) => {
    if (view === 'files' || view === 'git') {
      setDocuments([])
      inspect({ view, path, staged, repository })
      showDetail(true)
    } else open({ type: 'remote', view, id })
  }
  function reference(path: string) {
    draftState[1]((v) => v + (v && !v.endsWith(' ') ? ' ' : '') + '@' + path + ' ')
    if (innerWidth <= 1120) showDetail(false)
    document.querySelector<HTMLTextAreaElement>('.composer textarea')?.focus()
  }
  const s = d?.session
  const directory = s?.directory
  const markdownProject = useMemo(
    () => (data.runtime && directory !== undefined ? { id, directory, preview } : undefined),
    [data.runtime, id, directory, preview],
  )
  useEffect(() => {
    // Refresh on lifecycle transitions, not on every streamed token.
    if (
      s &&
      data.runtime &&
      remote.index?.sessions.some(
        (item) =>
          item.id === id &&
          (item.title !== s.title ||
            item.awaitingAnswer !== s.awaitingAnswer ||
            item.runningTurn !== s.runningTurn ||
            item.workNow?.jobs.filter((j) => j.background).length !==
              s.workNow?.jobs.filter((j) => j.background).length),
      )
    )
      remote.refresh()
  }, [s?.title, s?.awaitingAnswer, s?.runningTurn, d?.progress?.background, id, data.runtime])
  const machine = remote.index?.machines.find((m) => m.id === s?.machine)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  useEffect(() => {
    if (!detail || !s?.active || s.thinking) return
    const ctrl = new AbortController()
    remote.api
      .request<RemoteFiles>('files', { kind: 'git', id, path: '.' }, ctrl.signal)
      .then((v) => {
        if (!ctrl.signal.aborted) setGit(v)
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setGit(undefined)
      })
    return () => ctrl.abort()
  }, [id, detail, s?.active, s?.thinking, remote.api])
  useEffect(() => {
    const el = list.current
    if (!el) return
    function anchor() {
      if (!follow.current || !el) return
      const form = el.querySelector('.question-card, .review-card')
      if (form && form.clientHeight > el.clientHeight) {
        el.scrollTop += form.getBoundingClientRect().top - el.getBoundingClientRect().top - 12
      } else el.scrollTop = el.scrollHeight
    }
    anchor()
    const observer = new ResizeObserver(anchor)
    observer.observe(el)
    return () => observer.disconnect()
  }, [
    d?.messages.at(-1)?.id,
    d?.messages.at(-1)?.text.length,
    d?.approvals.length,
    d?.compaction?.state,
    d?.compaction?.reason,
  ])
  useReturnPosition(
    returnView,
    d && 'remote/' + id,
    list,
    follow,
    d?.before
      ? (anchor, count) => older(true, { anchor, count }).catch((e) => notify(errorMessage(e)))
      : undefined,
  )
  const invoke: Invoke = async (op, fields = {}) => {
    if (busy) return false
    if (!navigator.onLine || network !== 'ready') {
      notify(tr('请等连接恢复并核对最新状态，操作未提交'))
      return false
    }
    setBusy(true)
    try {
      const result =
        op === 'refresh'
          ? {}
          : await remote.api.request<{ id?: string; added?: number; queued?: number }>(op, {
              id,
              ...fields,
            })
      if (op === 'change' && s && 'field' in fields)
        rememberLaunch(data, s.machine, s.id, fields.field === 'compactModel' ? 'compact' : 'launch')
      if (!alive.current) return true
      if (result.id && result.id !== id) {
        selectRemote(result.id)
        if (op === 'handoff') notify(tr('交接摘要已存为草稿，核对后再发送。原会话保持不变。'))
        else if (s?.links.length) notify(tr('已切换到新会话，原有私聊仍关联旧会话，请按需重新绑定'))
      }
      if (['action', 'send', 'handoff', 'forkAt', 'removeRecord'].includes(op) && modal) open(null)
      if (op === 'removeRecord') {
        selectRemote('')
        notify(tr('已移除工作台记录。原生历史仍保留。'))
      }
      if (op === 'change' && data.runtime && !modal) notify(tr('已保存会话设置，下一轮生效'))
      if (op === 'feishuAccess') notify(tr('已更新本会话的飞书权限，下一轮生效'))
      if (op === 'syncTopic') notify(tr('已开启本人话题同步，仅同步新消息'))
      if (op === 'unlink' && data.runtime) notify(tr('已关闭当前会话的同步'))
      if (op === 'syncNative')
        notify(result.added ? tr('已追加 ') + result.added + tr(' 条原生消息') : tr('已是最新记录'))
      if ('queued' in result && result.queued) notify(tr('已加入队列 · 第 ') + result.queued + tr(' 条'))
      else if (
        op === 'send' ||
        op === 'answer' ||
        (op === 'queue' && 'action' in fields && (fields.action === 'force' || fields.action === 'steer'))
      )
        follow.current = true
      reload((v) => v + 1)
      remote.refresh()
      return true
    } catch (e) {
      if (alive.current) {
        notify(
          e instanceof TypeError && ['send', 'answer', 'decide', 'queue'].includes(op)
            ? tr('未收到确认，请联网后核对执行记录。未自动重发。')
            : errorMessage(e),
        )
        if (['queue', 'change', 'send', 'decide', 'answer'].includes(op)) reload((v) => v + 1)
      }
      return false
    } finally {
      if (alive.current) setBusy(false)
    }
  }
  if (!s || !d)
    return (
      <main>
        <header>
          {menu}
          <h3>{tr('开发会话')}</h3>
        </header>
        <div className="empty">
          {network === 'offline' ? (
            <PageState kind="empty" title={tr('设备离线，联网后自动同步')} />
          ) : error ? (
            <PageState
              kind="error"
              title={tr('暂时无法读取会话')}
              detail={error}
              action={() => reload((v) => v + 1)}
              label={tr('重新连接')}
            />
          ) : (
            <PageState title={tr('正在读取会话…')} />
          )}
        </div>
      </main>
    )
  const pending = d.approvals.length > 0
  const ready = { busy, invoke }
  const name = agentName(s)
  const rows = activityRows(d.messages, !!data.runtime)
  const handoff = () => void invoke('handoff')
  const summary = (i: number) =>
    data.runtime && s.agent === 'claude' && !s.imported ? singleReply(rows, i, s.thinking) : undefined
  return (
    <main>
      <ThreadBar
        id={id}
        title={sessionTitle(s)}
        rename={
          data.runtime && !s.thinking
            ? () => open({ type: 'rename', target: { id: s.id, title: sessionTitle(s), remote: true } })
            : undefined
        }
        menu={menu}
        detail={!!documentLink || detail}
        detailProgress={
          checklist.length && !documentLink && !side
            ? { name: d.todos.length ? tr('任务进度') : tr('回复清单'), value: todoProgress(checklist) }
            : undefined
        }
        showDetail={documentLink ? closePreview : showDetail}
        project={projectName(s.directory)}
        location={[
          machine ? machineName(machine) : s.machine,
          name,
          polling && tr('实时连接中断，定时刷新中'),
        ]
          .filter(Boolean)
          .join(' · ')}
        status={
          !s.active
            ? s.archived
              ? tr('已归档')
              : s.nativeId && machine
                ? tr('待恢复')
                : tr('已离线')
            : pending
              ? s.awaitingAnswer
                ? tr('待回答')
                : tr('待审批')
              : s.thinking
                ? d.progress?.background
                  ? tr('后台运行中 ') + d.progress.background + tr(' 项')
                  : tr('执行中')
                : s.local
                  ? tr('本地控制')
                  : tr('在线')
        }
        tone={!s.active ? 'off' : pending ? 'warn' : s.thinking ? 'busy' : 'ok'}
        settings={() => show('settings')}
        sync={s.plugin ? undefined : () => show('sync')}
        extra={
          href ? (
            <a
              className="icon terminal"
              title={tr('打开远程终端（新窗口）')}
              href={href + '/terminal'}
              target="_blank"
              rel="noreferrer"
            >
              <SquareTerminal size={18} />
            </a>
          ) : undefined
        }
      >
        {data.runtime && d.messages.length > 0 && (
          <button onClick={viewAll} disabled={!!loading}>
            <History />
            {tr('查看全部记录')}
          </button>
        )}
        {data.runtime && !d.isolatedReview && (
          <button onClick={() => show('workspace')}>
            <SquareTerminal />
            {tr('开发工具')}
          </button>
        )}
        {data.runtime && !d.isolatedReview && d.messages.length > 0 && (
          <button disabled={busy} onClick={handoff}>
            <ArrowUpRight />
            {tr('带摘要新建会话')}
          </button>
        )}
        {data.runtime && !d.isolatedReview && s.active && !s.plugin && (
          <button onClick={() => open({ type: 'schedules', session: id })}>
            <Clock />
            {tr('管理定时任务')}
          </button>
        )}
        {!d.isolatedReview && (
          <>
            <button onClick={() => show('files')}>
              <Folder />
              {tr('浏览文件')}
            </button>
            <button onClick={() => show('git')}>
              <GitBranch />
              {tr('Git 变更')}
            </button>
          </>
        )}
        {s.thinking || pending ? (
          <button disabled={busy} onClick={() => invoke('action', { action: 'abort' })}>
            <Square />
            {tr('中断任务')}
          </button>
        ) : null}
        {href && (
          <a href={href} target="_blank" rel="noreferrer">
            <ArrowUpRight />
            {tr('在远端打开')}
          </a>
        )}
      </ThreadBar>
      {network !== 'ready' && (
        <div role="status" className="remote-error">
          {network === 'offline'
            ? tr('设备离线 · 保留草稿，联网后同步任务状态')
            : error
              ? tr('连接中断 · 正在重新获取任务状态')
              : tr('正在同步最新状态…')}
        </div>
      )}
      <div className={documentLink ? 'chat-layout with-document' : 'chat-layout'}>
        <div className="chat">
          <div
            className="stream"
            ref={list}
            data-update-thread={'remote/' + id}
            data-loaded={d.expanded ? d.messages.length : undefined}
            data-update-blocked={
              busy || pending || s.thinking || !!loading || network !== 'ready' || !!side
            }
            onScroll={(e) => {
              const el = e.currentTarget
              follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 100
            }}
          >
            <div className="turns">
              {(d.before || showHistory) && (
                <div className="older-messages">
                  {loading === 'all' ? (
                    <>
                      <span role="status">
                        {tr('正在加载全部记录')}
                        {read > 0 && tr(' · 已读取 ') + read + tr(' 条')}
                      </span>
                      <button className="link" onClick={pause}>
                        {tr('暂停加载')}
                      </button>
                    </>
                  ) : d.before ? (
                    <>
                      <button
                        className="link"
                        disabled={!!loading}
                        onClick={() => {
                          follow.current = false
                          void older().catch((e) => notify(errorMessage(e)))
                        }}
                      >
                        {loading ? tr('正在加载…') : tr('加载更早的消息')}
                      </button>
                      {data.runtime && (
                        <button className="link" disabled={!!loading} onClick={viewAll}>
                          {tr('查看全部记录')}
                        </button>
                      )}
                    </>
                  ) : (
                    <>
                      <span>{tr('已到会话开头')}</span>
                      <button
                        className="link"
                        onClick={() => {
                          follow.current = true
                          setShowHistory(false)
                          if (list.current) list.current.scrollTop = list.current.scrollHeight
                        }}
                      >
                        {tr('回到最新消息')}
                      </button>
                    </>
                  )}
                </div>
              )}
              {!d.messages.length && !pending && (
                <div className="empty">
                  <AgentIcon agent={s.agent} size={38} />
                  <h2>{name}</h2>
                  <p>{tr('在 {0} 中开始编程', projectName(s.directory))}</p>
                  {!d.isolatedReview && (
                    <div className="workspace-shortcuts">
                      <button onClick={() => show('files')}>
                        <Folder />
                        {tr('项目文件')}
                      </button>
                      <button onClick={() => show('git')}>
                        <GitBranch />
                        {tr('查看变更')}
                      </button>
                      {data.runtime && (
                        <button onClick={() => show('workspace')}>
                          <SquareTerminal />
                          {tr('项目工具')}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}
              {rows.map((m, i) =>
                Array.isArray(m) ? (
                  <ExecutionSteps rows={m} key={m[0].id} session={s} onUsage={setLegacyUsage} />
                ) : m.role === 'user' ? (
                  <UserText
                    turnId={m.id}
                    key={m.id}
                    session={s.id}
                    imageIds={m.imageIds}
                    body={m.text}
                    scheduled={m.scheduled}
                    source={m.source}
                    at={m.time}
                    queued={m.queued}
                    steered={!!m.steeredInto}
                  />
                ) : m.scheduleReceipt ? (
                  <div className="schedule-receipt" data-turn-id={m.id} key={m.id}>
                    <strong>
                      <Clock size={15} /> {brand.name} {tr('· 定时任务')}
                    </strong>
                    <div>{m.text}</div>
                    <button className="link" onClick={() => open({ type: 'schedules', session: id })}>
                      {tr('管理定时任务')}
                    </button>
                  </div>
                ) : m.role === 'tool' ? (
                  <div className="tool-event" data-turn-id={m.id} key={m.id}>
                    <SquareTerminal size={14} />
                    {m.text}
                  </div>
                ) : m.role === 'error' ? (
                  <div key={m.id} className="error" data-turn-id={m.id}>
                    {m.text} {summary(i)}
                  </div>
                ) : (
                  <div key={m.id} className="assistant" data-turn-id={m.id}>
                    <div className="sender">
                      <AgentIcon agent={s.agent} size={23} />
                      <strong>{name}</strong>
                      <span>{time(m.time)}</span>
                      {m.live ? <span>{tr('输出中…')}</span> : <CopyButton text={m.text} />}
                    </div>
                    {summary(i) && <div className="single-reply">{summary(i)}</div>}
                    <div className="answer">
                      <Text project={markdownProject}>{m.text}</Text>
                    </div>
                  </div>
                ),
              )}
              {d.approvals.map((a) =>
                a.questions ? (
                  <QuestionCard key={a.id} id={a.id} questions={a.questions} {...ready} />
                ) : (
                  <Approval
                    key={a.id}
                    a={a}
                    href={href}
                    project={data.runtime ? s.directory : undefined}
                    {...ready}
                  />
                ),
              )}
              {(d.dispatch || d.reviewMetrics) && <TurnReport detail={d} />}
              {d.compaction && (
                <CompactStatus
                  info={d.compaction}
                  busy={busy}
                  handoff={handoff}
                  configure={
                    data.runtime && s.agent === 'claude' && !s.thinking ? () => show('settings') : undefined
                  }
                />
              )}
              {s.thinking && pending && !!d.progress?.background && (
                <small>
                  {tr('后台运行中')} {d.progress.background} {tr('项 · 无进展计时已暂停')}
                </small>
              )}
              {s.thinking && !pending && d.deadline && (
                <DeadlineStatus key={s.runningTurn} {...d.deadline} />
              )}
              {s.thinking && !pending && (
                <div className="pending">
                  <LoaderCircle size={16} className="spin" />
                  {d.progress ? (
                    <LiveProgress key={s.runningTurn} progress={d.progress} />
                  ) : (
                    name + tr(' 正在执行…')
                  )}
                </div>
              )}
            </div>
          </div>
          <div className="compose-wrap">
            {pending && awayFromRequest && (
              <button
                className="jump-review"
                onClick={() => {
                  const card = list.current?.querySelector<HTMLElement>('.question-card,.review-card')
                  card?.scrollIntoView({ block: 'start' })
                  card?.focus({ preventScroll: true })
                }}
              >
                <ShieldQuestion size={16} />
                {d.approvals.length} {tr('项待你处理')}{' '}
                <strong>
                  {tr('查看请求')} <ArrowUp size={14} />
                </strong>
              </button>
            )}
            {s.continuation && (
              <div
                className="topic-scope recovery-notice"
                role="status"
                data-continuation={s.continuation.state}
              >
                <span>
                  <strong>
                    {s.continuation.trigger === 'restart' ? tr('服务重启') : tr('执行器异常退出')}
                  </strong>
                  {' · '}
                  {s.continuation.state === 'checking'
                    ? tr('正在核对原生会话与工作区')
                    : s.continuation.state === 'running'
                      ? tr('已续接原任务，写操作需要重新审批')
                      : s.continuation.state === 'completed'
                        ? tr('已续接并完成原任务')
                        : tr('自动续接已暂停，请核对现场')}
                  {' · '}
                  {tr('中断前已完成 {0} 步', s.continuation.completed)}
                </span>
                {s.continuation.state !== 'blocked' && (
                  <button className="link" onClick={() => show('git')}>
                    {tr('核对变更')}
                  </button>
                )}
              </div>
            )}
            {d.missingReply && !s.thinking && (
              <div className="topic-scope recovery-notice" role="status">
                <span>{tr('上一条消息没有收到 Claude 的回复。会话已保留，未自动重发。')}</span>
                {!d.reviewDraft && !d.queue && !draftState[0] && !d.messages.at(-1)?.imageIds?.length && (
                  <button className="link" onClick={() => draftState[1](d.messages.at(-1)?.text ?? '')}>
                    {tr('放回输入框')}
                  </button>
                )}
              </div>
            )}
            {(d.interrupted || d.outcome) && !s.thinking && (
              <div className="topic-scope recovery-notice" role="status">
                <Outcome detail={d} />
                {!d.isolatedReview && (
                  <button className="link" onClick={() => show('git')}>
                    {tr('核对变更')}
                  </button>
                )}
                {!d.isolatedReview && !d.reviewDraft && !d.queue && !draftState[0] && (
                  <button className="link" onClick={() => draftState[1](recoveryDraft(d))}>
                    {tr('起草续接指令')}
                  </button>
                )}
                {!d.isolatedReview && data.runtime && !d.reviewDraft && (
                  <button className="link" disabled={busy} onClick={handoff}>
                    {tr('带摘要新建会话')}
                  </button>
                )}
              </div>
            )}
            {d.isolatedReview ? (
              <p className="muted">{tr('只读评审 · 结果仅回传本人飞书私聊')}</p>
            ) : (
              <Composer
                key={s.id}
                s={s}
                usage={d.usage ?? (!s.thinking ? legacyUsage : undefined) ?? d.tokens}
                queue={d.queue}
                show={show}
                reviewDraft={d.reviewDraft}
                messages={d.messages}
                draftState={draftState}
                {...ready}
              />
            )}
          </div>
        </div>
        {documentLink ? (
          <aside className="document-panel" aria-label={tr('文档预览')}>
            <PreviewDivider />
            <Suspense fallback={<div className="muted">{tr('正在打开文件…')}</div>}>
              <ProjectDocument
                key={documentLink.path}
                link={documentLink}
                panel={{
                  preview: followDocument,
                  back: () => {
                    if (documents.length === 1) showDetail(true)
                    setDocuments((stack) => stack.slice(0, -1))
                  },
                  close: closePreview,
                  backLabel:
                    documents.length > 1
                      ? tr('返回上一篇')
                      : side
                        ? tr('返回文件浏览')
                        : tr('返回会话详情'),
                  reference: s.active && !s.local ? reference : undefined,
                }}
              />
            </Suspense>
          </aside>
        ) : (
          detail && (
            <>
              <div className="shade inspector" onClick={() => showDetail(false)} />
              {side ? (
                <aside className="details browser-panel">
                  <div className="detail-heading">
                    <button className="link" onClick={() => inspect(undefined)}>
                      {tr('会话详情')}
                    </button>
                    <div className="file-tabs">
                      <button aria-pressed={side.view === 'files'} onClick={() => show('files')}>
                        {tr('文件')}
                      </button>
                      <button aria-pressed={side.view === 'git'} onClick={() => show('git')}>
                        Git
                      </button>
                    </div>
                    <button title={tr('关闭详情')} className="icon" onClick={() => showDetail(false)}>
                      <X size={16} />
                    </button>
                  </div>
                  <Files
                    key={JSON.stringify(side)}
                    repository={side.repository}
                    id={id}
                    git={side.view === 'git'}
                    path={side.path}
                    staged={side.staged}
                    reference={s.active && !s.local ? reference : undefined}
                    preview={data.runtime ? preview : undefined}
                  />
                </aside>
              ) : (
                <Sidebar
                  d={d}
                  checklist={checklist}
                  git={git}
                  show={show}
                  close={() => showDetail(false)}
                />
              )}
            </>
          )
        )}
      </div>
      {modal?.id === id && (
        <Dialog title={label[modal.view]} wide={modal.view === 'snapshots' || modal.view === 'workspace'}>
          <div className="body">
            {modal.view === 'extensions' ? (
              <Extensions key={s.id} s={s} insert={insertExtension} />
            ) : modal.view === 'workspace' ? (
              <WorkspaceTools key={s.id} s={s} insert={insertExtension} invoke={invoke} busy={busy} />
            ) : modal.view === 'snapshots' ? (
              <TurnFiles key={s.id} session={s} />
            ) : modal.view === 'settings' ? (
              <Settings
                s={s}
                {...ready}
                usage={
                  web
                    ? () => window.open(web + '/settings/usage', '_blank', 'noopener,noreferrer')
                    : undefined
                }
              />
            ) : (
              <Sync s={s} invoke={invoke} busy={busy} />
            )}
          </div>
        </Dialog>
      )}
    </main>
  )
}
