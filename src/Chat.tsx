import { sessionTitle } from './sessions.ts'
import { tr } from './i18n.ts'
import { useReturnPosition } from './workspace-update.ts'
import { nativeRequest } from './remote.ts'
import { PageState } from './PageState.tsx'
import { useAttachments } from './Pictures.tsx'
import { brand, projectImage, picturePrompt, type RemoteFiles } from '../shared.ts'
import { createContext, memo, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ReactNode } from 'react'
import { MarkdownCode } from './MarkdownCode.tsx'
import Markdown, { type Components, defaultUrlTransform } from 'react-markdown'
import { fileRoute, projectLink, type ProjectContext } from './project-links.ts'
import { markdownPlugins } from './markdown.ts'
import {
  Atom,
  Brain,
  Box,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  Folder,
  GitBranch,
  LoaderCircle,
  Maximize2,
  Pencil,
  Archive,
  RefreshCw,
  Server,
  ShieldCheck,
  Square,
  Terminal,
  X,
  CornerDownLeft,
  FileCode2,
  MessageSquareText,
  Radio,
} from 'lucide-react'
import { agents, platformNames, defaults, effortNames, modeName, modelName } from '../shared.ts'
import type { Change, Message, Session } from '../shared.ts'
import { useInputHistory } from './useInputHistory.ts'
import { ThreadBar, SyncStatus, UserText, useDraft } from './ThreadUI.tsx'
import { Badge, Brand, CopyButton, Dialog, Logo, Stats, time, useUI } from './ui.tsx'
import { RunControls } from './SessionSettings.tsx'
import { AssistantUsage, MemoryUsage } from './AgentMemory.tsx'
import { TaskFollowup } from './TaskFollowup.tsx'
import { BotActions } from './BotActions.tsx'
import { SessionBotModel } from './BotModel.tsx'
import { Evidence, ProjectButton } from './ProjectSources.tsx'

function Syntax({ line }: { line: string }) {
  return line
    .split(
      /('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|\/[^/]+\/[ig]*|\b(?:if|function|export|return|let|true|false|const|import|from|new|async|await|undefined|null|interface|type|string|number|class)\b|\b\d+\b|\w+(?=\())/g,
    )
    .map((s, i) =>
      i % 2 === 0 ? (
        s
      ) : (
        <span
          key={i}
          className={
            /^['"/]/.test(s)
              ? 'string'
              : /^\d+$/.test(s)
                ? 'number'
                : /^(validate|test|expect|set|login|toBe)/.test(s)
                  ? 'fn'
                  : 'keyword'
          }
        >
          {s}
        </span>
      ),
    )
}
export function FileIcon({ path }: { path: string }) {
  return path.endsWith('tsx') ? (
    <Atom className="tsx" color="#17aeda" size={16} />
  ) : path.endsWith('.ts') ? (
    <span className="ts">TS</span>
  ) : (
    <FileCode2 size={15} />
  )
}
function Patch({ file, full = false }: { file: Change; full?: boolean }) {
  const { open } = useUI()
  const [collapsed, collapse] = useState(false)
  const [expanded, expand] = useState(full)
  let before = 0,
    after = 0,
    started = false
  const rows: ReactNode[] = []
  for (const line of file.patch.split('\n')) {
    const match = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)/)
    if (match) {
      if (started)
        rows.push(
          <div key={rows.length} className="patchsep">
            ···
          </div>,
        )
      before = +match[1]
      after = +match[2]
      started = true
      continue
    }
    if (!started || !line) continue
    const add = line.startsWith('+'),
      del = line.startsWith('-')
    const num = del ? before : after
    if (!add) before++
    if (!del) after++
    rows.push(
      <div key={rows.length} className={'line ' + (add ? 'plus' : del ? 'minus' : '')}>
        <i>{num}</i>
        <b>{line[0]}</b>
        <code>
          <Syntax line={line.slice(1)} />
        </code>
      </div>,
    )
  }
  return (
    <div className="patch">
      <div className="patch-title">
        <button className="plain" onClick={() => collapse(!collapsed)}>
          {collapsed ? <ChevronRight /> : <ChevronDown />}
          <FileIcon path={file.path} />
          <span>{file.path}</span>
        </button>
        <Stats changes={[file]} />
        {full ? (
          <CopyButton text={file.patch} />
        ) : (
          <button className="icon" title={tr('展开差异')} onClick={() => open({ type: 'diff', file })}>
            <Maximize2 size={15} />
          </button>
        )}
      </div>
      {!collapsed && (
        <>
          <div className="lines">
            <div>
              {rows.length ? (
                expanded ? (
                  rows
                ) : (
                  rows.slice(0, 10)
                )
              ) : (
                <p className="muted">{tr('未获取到文本差异')}</p>
              )}
            </div>
          </div>
          {!expanded && rows.length > 10 && (
            <button className="morelines" onClick={() => expand(true)}>
              {tr('展开剩余')} {rows.length - 10} {tr('行')}
            </button>
          )}
        </>
      )}
    </div>
  )
}
export function DiffDialog({ file }: { file: Change }) {
  return (
    <Dialog title={tr('文件变更')} wide>
      <div className="body">
        <Patch file={file} full />
      </div>
    </Dialog>
  )
}
function ProjectImage({ href, alt, project }: { href: string; alt: string; project: ProjectContext }) {
  const linked = useContext(InsideLink)
  const node = useRef<HTMLSpanElement>(null)
  const [image, show] = useState('')
  const link = fileRoute(href.slice(1))
  useEffect(() => {
    if (!node.current || !link || !projectImage(link.path)) return
    const ctrl = new AbortController()
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return
      observer.disconnect()
      void nativeRequest<RemoteFiles>('files', { id: link.id, kind: 'file', path: link.path }, ctrl.signal)
        .then((f) => {
          if (!ctrl.signal.aborted) show(f.image ?? '')
        })
        .catch(() => {
          /* The link opens the full error and retry view. */
        })
    })
    observer.observe(node.current)
    return () => {
      observer.disconnect()
      ctrl.abort()
    }
  }, [href])
  if (!link || !projectImage(link.path)) return <span>{alt}</span>
  const content = (
    <span className="project-image" ref={node}>
      {image ? <img src={image} alt={alt} /> : alt || tr('查看图片')}
    </span>
  )
  if (linked) return content
  return (
    <a
      href={href}
      onClick={(event) => {
        if (!project.preview || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
        event.preventDefault()
        project.preview(link)
      }}
    >
      {content}
    </a>
  )
}

// Keep the React element types stable as the composer, timeline or streamed
// Markdown changes. Replacing the image component resets its observer and URL.
const MarkdownProject = createContext<ProjectContext | undefined>(undefined)
const InsideLink = createContext(false)
const markdownComponents: Components = {
  pre: MarkdownCode,
  img: function InlineImage({ src, alt }) {
    const project = useContext(MarkdownProject)
    if (
      !project ||
      typeof src !== 'string' ||
      !src.startsWith('/#file/') ||
      fileRoute(src.slice(1))?.id !== project.id
    )
      return <span>{alt}</span>
    return <ProjectImage key={src} href={src} alt={alt ?? ''} project={project} />
  },
  a: function MarkdownLink({ href, children }) {
    const project = useContext(MarkdownProject)
    const internal = project && href && href.startsWith('/#file/')
    return (
      <a
        href={href}
        target={internal ? '_self' : '_blank'}
        rel="noreferrer"
        onClick={(event) => {
          if (
            !internal ||
            !project.preview ||
            event.button !== 0 ||
            event.ctrlKey ||
            event.metaKey ||
            event.shiftKey ||
            event.altKey
          )
            return
          const link = fileRoute(href.slice(1))
          if (link?.id !== project.id) return
          event.preventDefault()
          project.preview(link)
        }}
      >
        <InsideLink.Provider value={true}>{children}</InsideLink.Provider>
      </a>
    )
  },
}

export const Text = memo(function Text({
  children,
  project,
}: {
  children: string
  project?: ProjectContext
}) {
  return (
    <div className="md">
      <MarkdownProject.Provider value={project}>
        <Markdown
          remarkPlugins={markdownPlugins}
          urlTransform={(url, key) =>
            project && (key === 'href' || key === 'src')
              ? (projectLink(url, project, location.origin) ?? defaultUrlTransform(url))
              : defaultUrlTransform(url)
          }
          components={markdownComponents}
        >
          {children}
        </Markdown>
      </MarkdownProject.Provider>
    </div>
  )
})
function Delivery({ delivery }: { delivery: NonNullable<Message['delivery']> }) {
  const { state, platform } = delivery
  const label = {
    sending: tr('正在发送'),
    retrying: tr('等待重新投递至'),
    sent: tr('已提交至'),
    notified: tr('已发送状态提示至'),
    skipped: tr('未发送至'),
    failed: tr('发送失败'),
    unknown: tr('发送状态未知'),
  }
  return (
    <Badge state={state === 'sent' ? 'ok' : state === 'sending' ? 'gray' : 'warn'}>
      {label[state]} {tr(platformNames[platform])}
    </Badge>
  )
}
function Turn({ m, s, name, index }: { index: number; m: Message; s: Session; name: string }) {
  const { data, act, open } = useUI()
  const [show, setShow] = useState(false)
  const changes = m.changes || []
  const prior = data.messages[index - 1]
  const retry =
    index === data.messages.length - 1 &&
    prior?.role === 'user' &&
    prior.codeVersion === s.codeVersion &&
    !s.inbox &&
    !s.archived
  const resend = () =>
    act('message', { id: s.id, body: prior.body, imageIds: prior.imageIds, codeVersion: s.codeVersion })
  if (m.role === 'user')
    return (
      <>
        <UserText
          turnId={m.id}
          session={s.id}
          imageIds={m.imageIds}
          body={m.body}
          at={m.time}
          source={m.source}
        />
        {m.draftReason && !s.archived && data.runtime && data.me.id === 'admin' && (
          <div className="muted" style={{ textAlign: 'right' }}>
            {m.draftReason} ·{' '}
            <button
              type="button"
              className="link"
              onClick={() =>
                open({
                  type: 'handoff',
                  id: s.id,
                  text: m.imageIds?.length && m.body === '[图片]' ? '' : m.body,
                  ref: m.id,
                  from: 'question',
                })
              }
            >
              {tr('编辑开发草稿')}
            </button>
          </div>
        )}
      </>
    )
  if (m.role === 'error')
    return (
      <div className="error turnerror" data-turn-id={m.id}>
        {m.body}
        {s.bot && prior?.role === 'user' && prior.memory && (
          <MemoryUsage bot={s.bot} trace={prior.memory} />
        )}
        {s.bot && <AssistantUsage answer={m.usage} selection={prior?.memory?.usage} />}
        {m.delivery && <Delivery delivery={m.delivery} />}
        {retry && (
          <button className="link" onClick={resend}>
            <RefreshCw size={13} />
            {tr('重试')}
          </button>
        )}
      </div>
    )
  return (
    <div className="assistant" data-turn-id={m.id}>
      <div className="sender">
        {data.bots.find((b) => b.id === s.bot)?.avatar || <Logo agent={s.agent} size={24} />}
        <strong>{name}</strong>
        {m.run && s.agent && (
          <span className="run-label" title={tr('本次设置 · ') + tr(modeName(s.agent, m.run.mode))}>
            {modelName(s.agent, m.run.model)} {tr('· 强度')} {tr(effortNames[m.run.effort])}
          </span>
        )}
        <span>{time(m.time)}</span>
        {m.draft && <Badge state="warn">{tr('草稿 · 未发送')}</Badge>}
        {m.delivery && <Delivery delivery={m.delivery} />}
      </div>
      <div className="answer">
        {!!m.steps?.length && (
          <div className="steps">
            <button onClick={() => setShow(!show)}>
              <CircleCheck size={15} />
              {tr('已完成')} {m.steps.length} {tr('个步骤')}
              {show ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </button>
            {show && (
              <ol>
                {m.steps.map((step, i) => (
                  <li key={i}>{step}</li>
                ))}
              </ol>
            )}
          </div>
        )}
        {s.bot && prior?.role === 'user' && prior.memory && (
          <MemoryUsage bot={s.bot} trace={prior.memory} />
        )}
        <Text>{m.body}</Text>
        {m.evidence && <Evidence session={s} message={m} />}
        {!!changes.length && <Patch file={changes[0]} />}
        {m.after && <Text>{m.after}</Text>}
        {s.bot && <AssistantUsage answer={m.usage} selection={prior?.memory?.usage} />}
        <div className="actions">
          <CopyButton text={m.body + (m.after ? '\n' + m.after : '')} />
          {s.bot && <BotActions session={s} origin={m.id} answer={m.body} />}
          {retry && (
            <button title={tr('重新生成')} className="icon" onClick={resend}>
              <RefreshCw size={15} />
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
function Details({ s, close, name }: { s: Session; close: () => void; name: string }) {
  const { data, open, go } = useUI()
  const bot = data.bots.find((b) => b.id === s.bot)
  const isGroup = s.groupRoom || s.links.some((l) => l.group)
  const settings = s.settings ?? defaults
  return (
    <aside className="details">
      <div className="detail-heading">
        <h4>{tr('会话详情')}</h4>
        {s.agent && !s.archived && (
          <button className="link edit-settings" onClick={() => open({ type: 'settings', id: s.id })}>
            {tr('设置')}
          </button>
        )}
        <button className="icon" title={tr('关闭详情')} onClick={close}>
          <X size={17} />
        </button>
      </div>
      <section>
        <div className="prop">
          <span>
            <Radio />
            {tr('会话状态')}
          </span>
          {s.status === 'idle' ? (
            <Badge state="ok">{tr('已完成')}</Badge>
          ) : s.status === 'failed' ? (
            <Badge state="warn">{tr('已中断')}</Badge>
          ) : (
            <Badge>{s.status === 'waiting' ? tr('排队中') : tr('执行中')}</Badge>
          )}
        </div>
        <div className="prop">
          <span>
            {bot ? <MessageSquareText /> : <Terminal />}
            {bot ? tr('智能体') : 'Agent'}
          </span>
          <b>
            <Logo agent={s.agent} size={16} />
            {name}
          </b>
        </div>
        {s.agent ? (
          <>
            <div className="prop">
              <span>
                <Box />
                {tr('模型')}
              </span>
              <b>{settings.model ? modelName(s.agent, settings.model) : tr('默认模型')}</b>
            </div>
            <div className="prop">
              <span>
                <Brain />
                {tr('思考强度')}
              </span>
              <b>{tr(effortNames[settings.effort])}</b>
            </div>
            <div className="prop">
              <span>
                <ShieldCheck />
                {tr('工作模式')}
              </span>
              <b>{tr(modeName(s.agent, settings.mode))}</b>
            </div>
            <div className="prop">
              <span>
                <Server />
                {tr('服务器')}
              </span>
              <b>{data.worker || tr('离线')}</b>
            </div>
            <div className="prop">
              <span>
                <Folder />
                {tr('工作目录')}
              </span>
              <b>{s.project}</b>
            </div>
            <div className="prop">
              <span>
                <GitBranch />
                {tr('分支')}
              </span>
              <code>{s.branch}</code>
            </div>
          </>
        ) : (
          <>
            {bot && bot.backend !== 'faq' && data.me.role === 'admin' && (
              <div className="prop">
                <span>
                  <Box />
                  {tr('模型')}
                </span>
                <b>{s.botModel?.id || bot.model || tr('跟随智能体默认')}</b>
              </div>
            )}
            <div className="prop">
              <span>
                <ShieldCheck />
                {tr('权限')}
              </span>
              <b>{tr('独立上下文')}</b>
            </div>
            <div className="prop">
              <span>
                <MessageSquareText />
                {tr('范围')}
              </span>
              <b>{isGroup ? tr('群聊') : tr('个人')}</b>
            </div>
          </>
        )}
      </section>
      {s.agent && (
        <section>
          <div className="section-title">
            <h4>
              {tr('文件变更')} <small>{s.changes.length}</small>
            </h4>
            {s.changes.length > 0 && <Stats changes={s.changes} />}
          </div>
          {s.changes.map((f) => (
            <button
              key={f.path}
              className="file"
              onClick={() => open({ type: 'diff', file: f })}
              title={f.path}
            >
              <FileIcon path={f.path} />
              <span>{f.path.split('/').pop()}</span>
              <Stats changes={[f]} />
            </button>
          ))}
          {!s.changes.length && <p className="muted">{tr('暂无变更')}</p>}
        </section>
      )}
      {s.codeVersion ? (
        <section>
          <h4>{tr('项目资料')}</h4>
          <p className="muted">
            {tr('该会话仅在工作台使用。')}
            {s.code ? tr('仅检索所选文件的固定版本。') : tr('授权已撤销。')}
          </p>
          <button className="link" onClick={() => open({ type: 'sources', id: s.id })}>
            {tr('管理授权')}
          </button>
        </section>
      ) : (
        <SyncStatus
          inbox={s.inbox}
          links={s.links}
          manage={() => (s.inbox ? go('channels') : isGroup ? go('bots') : open({ type: 'sync' }))}
        />
      )}
    </aside>
  )
}
function Composer({
  s,
  name,
  busy,
  starters,
}: {
  s: Session
  name: string
  busy: boolean
  starters: HTMLDivElement | null
}) {
  const { act, open, data } = useUI()
  const canStartDev = !s.agent && data.runtime && data.me.role === 'admin'
  const bot = data.bots.find((b) => b.id === s.bot)
  const policy = bot?.policy
  const [value, input] = useDraft('local/' + s.id)
  const history = useInputHistory(
    () =>
      data.messages
        .filter(
          (m) =>
            m.role === 'user' &&
            m.source === 'web' &&
            !m.imageIds?.length &&
            !m.ownerActivity &&
            !m.ownerConfig &&
            !m.draft,
        )
        .map((m) => m.body),
    input,
  )
  const [sending, sendState] = useState(false)
  const [report, showReport] = useState('')
  const [privateQuestion, setPrivateQuestion] = useState<string>()
  const activeRequest = useRef(0)
  useEffect(() => {
    const hide = () => {
      activeRequest.current++
      setPrivateQuestion(undefined)
      showReport('')
    }
    document.addEventListener('visibilitychange', hide)
    return () => {
      activeRequest.current++
      document.removeEventListener('visibilitychange', hide)
    }
  }, [])
  useEffect(() => {
    if (!report) return
    const timer = setTimeout(() => showReport(''), 60000)
    return () => clearTimeout(timer)
  }, [report])
  useEffect(() => {
    if (!privateQuestion || busy || document.hidden || data.messages.at(-2)?.id !== privateQuestion) return
    setPrivateQuestion(undefined)
    if (!data.messages.at(-1)?.ownerActivity) return
    const request = activeRequest.current
    void act('activity', { id: s.id, question: privateQuestion }).then((response) => {
      if (response?.privateReply && !document.hidden && activeRequest.current === request)
        showReport(response.privateReply)
    })
  }, [privateQuestion, busy, act, data.messages, s.id])
  const [saving, setSaving] = useState(false)
  const box = useRef<HTMLTextAreaElement>(null)
  const backend = bot?.backend
  const pictures = useAttachments(
    s.id,
    backend === 'personal' || backend === 'model',
    box,
    input,
    sending || busy || saving,
  )
  useEffect(() => {
    if (box.current) {
      box.current.style.height = 'auto'
      box.current.style.height = box.current.scrollHeight + 'px'
    }
  }, [value])
  async function send() {
    if ((!value.trim() && !pictures.has) || sending || busy || saving) return
    sendState(true)
    const request = ++activeRequest.current
    setPrivateQuestion(undefined)
    showReport('')
    const result = await pictures.submit(async (imageIds) => {
      const response = await act('message', {
        id: s.id,
        body: value.trim() ? value : picturePrompt,
        codeVersion: s.codeVersion,
        imageIds,
      })
      if (request === activeRequest.current && !document.hidden) {
        setPrivateQuestion(response?.privateQuestion)
        if (response?.privateReply) showReport(response.privateReply)
      }
      return response
    })
    if (result) input('')
    sendState(false)
    box.current?.focus()
  }
  if (s.archived)
    return (
      <button className="btn primary restore" onClick={() => act('update', { id: s.id, archived: false })}>
        {tr('恢复会话')}
      </button>
    )
  if (s.inbox) {
    const origin = s.inbox
    const last = data.messages.at(-1)
    const retryReview =
      !busy &&
      s.status === 'failed' &&
      last?.role === 'error' &&
      last.mrReview &&
      data.me.id === 'admin' &&
      data.me.role === 'admin' &&
      backend === 'personal' &&
      data.platforms.feishu === 'online' &&
      s.links.length === 1 &&
      !s.links[0].group
    return (
      <div className="platform-inbox">
        {s.notice && <div className="error">{tr(s.notice)}</div>}
        <div>
          <Brand p={origin} />
          <strong>
            {tr(platformNames[origin])}
            {tr('机器人')}
          </strong>
          <span className="grow">
            {!s.links.length
              ? tr('已停止同步')
              : policy === 'draft'
                ? tr('只生成草稿')
                : policy === 'paused'
                  ? tr('已暂停回复')
                  : tr('原会话回复')}
          </span>
          {retryReview && (
            <button
              className="btn"
              disabled={sending}
              onClick={async () => {
                sendState(true)
                try {
                  await act('recovery/mr', { failed: last.id })
                } finally {
                  sendState(false)
                }
              }}
            >
              {tr('重试评审并回复私聊')}
            </button>
          )}
          {busy ? (
            <button className="btn" onClick={() => act('stop', { id: s.id })}>
              {tr('停止处理')}
            </button>
          ) : (
            <BotActions session={s} />
          )}
        </div>
        <small>
          {tr('请在')}
          {tr(platformNames[origin])}
          {tr('中给机器人发消息。这里记录收到的消息、智能体的处理结果和发送状态。')}
        </small>
      </div>
    )
  }
  return (
    <div className="compose-wrap">
      {starters &&
        s.bot &&
        !data.messages.length &&
        !busy &&
        !value &&
        !sending &&
        createPortal(
          <div className="workspace-shortcuts">
            {(
              [
                [MessageSquareText, tr('分析问题'), tr('请帮我分析这个问题，列出可能的原因和验证方法。\n')],
                [
                  CircleCheck,
                  tr('整理待办'),
                  tr('请从下面的内容中整理出待办事项，标明负责人和截止时间。\n'),
                ],
                [Pencil, tr('起草回复'), tr('请根据以下信息，帮我起草一段简短的回复。\n')],
              ] as const
            ).map(([Icon, title, prompt]) => (
              <button
                key={title}
                onClick={() => {
                  input(prompt)
                  box.current?.focus()
                }}
              >
                <Icon />
                {title}
              </button>
            ))}
          </div>,
          starters,
        )}
      {s.notice && <div className="error">{tr(s.notice)}</div>}
      {s.links.length > 0 && policy && policy !== 'auto' ? (
        <p className="muted">{tr('仅保存在工作台，回复不会发到办公平台。')}</p>
      ) : (
        s.links[0]?.group && (
          <div className="error">
            {tr('此消息和回复将同步发送至')}
            {tr(platformNames[s.links[0].platform])}
            {tr('群')} {s.links[0].chat}
          </div>
        )
      )}
      {report && data.me.id === 'admin' && data.me.role === 'admin' && (
        <div role="status" className="memory-tip memory-activity">
          <div className="between">
            <strong>
              <ShieldCheck size={15} />
              {tr('仅本次可见 · 60 秒后隐藏')}
            </strong>
            <button className="icon" title={tr('隐藏活动')} onClick={() => showReport('')}>
              <X size={15} />
            </button>
          </div>
          {report}
        </div>
      )}
      <div
        className="composer"
        data-update-blocked={sending || pictures.sending || saving}
        {...pictures.events}
      >
        {pictures.preview}
        <ProjectButton session={s} />
        <textarea
          ref={box}
          readOnly={sending}
          rows={1}
          value={value}
          placeholder={tr('给 {0} 发送消息…', name)}
          onBlur={history.reset}
          onChange={(e) => {
            history.reset()
            input(e.target.value)
          }}
          onKeyDown={(e) => {
            if (!pictures.has && history.navigate(e)) return
            if (
              e.key === 'Enter' &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing &&
              !matchMedia('(pointer: coarse)').matches
            ) {
              e.preventDefault()
              void send()
            }
          }}
        />
        <div className="compose-bar">
          {pictures.picker}
          <div className="separator" />
          {s.agent ? (
            <RunControls session={s} saving={saving || sending} setSaving={setSaving} />
          ) : (
            <>
              <button
                className="selector"
                title={tr('选择智能体并新建会话')}
                onClick={() => open({ type: 'new', bot: true })}
              >
                <Logo agent={s.agent} size={16} />
                <span>{name}</span>
                <ChevronDown size={14} />
              </button>
              {bot && (
                <SessionBotModel
                  key={s.id}
                  session={s}
                  bot={bot}
                  disabled={busy || saving || sending}
                  saving={setSaving}
                />
              )}
              <BotActions session={s} />
            </>
          )}
          {busy ? (
            <button className="submit" title={tr('停止任务')} onClick={() => act('stop', { id: s.id })}>
              <Square fill="white" size={13} />
            </button>
          ) : (
            <button
              className="submit"
              title={tr('发送')}
              disabled={(!value.trim() && !pictures.has) || sending || saving}
              onClick={send}
            >
              <ArrowUp size={20} strokeWidth={2.3} />
            </button>
          )}
        </div>
      </div>
      <div className={canStartDev ? 'compose-hint assistant-hint' : 'compose-hint'}>
        {canStartDev ? (
          <>
            {tr('智能体咨询 · 使用独立权限')}
            <button
              className="link"
              title={tr('在新开发会话中选择模型和访问权限')}
              onClick={() => open({ type: 'new' })}
            >
              <Terminal size={13} />
              {tr('新建开发会话')}
            </button>
          </>
        ) : (
          <>
            <CornerDownLeft size={12} /> {tr('发送')} <span>·</span> {tr('Shift + Enter 换行')}
          </>
        )}
      </div>
    </div>
  )
}
function Elapsed({ start }: { start: number }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  return (
    <span className="run-label">
      {tr('已用')} {Math.max(0, Math.floor((now - start) / 1000))} {tr('秒')}
    </span>
  )
}

export default function Chat({
  menu,
  detail,
  showDetail,
}: {
  menu: ReactNode
  detail: boolean
  showDetail: (v: boolean) => void
}) {
  const { data, open, act, remote, returnView } = useUI()
  const stream = useRef<HTMLDivElement>(null)
  const s = data.sessions.find((s) => s.id === data.selected)
  const [starters, setStarters] = useState<HTMLDivElement | null>(null)
  const last = data.messages.at(-1)
  const busy = s?.status === 'running' || s?.status === 'waiting'
  const follow = useRef(true)
  useLayoutEffect(() => {
    follow.current = true
  }, [s?.id])
  useLayoutEffect(() => {
    if (stream.current && follow.current)
      stream.current.scrollTop = data.messages.length <= 2 && !busy ? 0 : stream.current.scrollHeight
  }, [s?.id, last?.id, busy])
  useReturnPosition(returnView, s && 'local/' + s.id, stream, follow)
  if (!s)
    return (
      <main>
        <header>
          {menu}
          <h3>{tr('会话')}</h3>
        </header>
        {remote.error && (data.runtime || data.bridge) ? (
          <div className="empty">
            <PageState
              kind="error"
              title={tr('暂时无法读取设备与会话')}
              detail={remote.error}
              action={remote.refresh}
            />
          </div>
        ) : (
          <div className="empty">
            <img src={brand.icon} alt={brand.name} width="48" />
            <h2>{tr('开始一段新会话')}</h2>
            <p>{tr('选择项目开始编程，或使用智能体分析问题、整理答复。')}</p>
            <button className="btn primary" onClick={() => open({ type: 'new' })}>
              {tr('新建会话')}
            </button>
          </div>
        )}
      </main>
    )
  const name = s.agent ? agents[s.agent] : data.bots.find((b) => b.id === s.bot)?.name || tr('智能体')
  return (
    <main>
      <ThreadBar
        key={s.id}
        id={s.id}
        title={sessionTitle(s)}
        menu={menu}
        detail={detail}
        showDetail={showDetail}
        project={s.project}
        channel={s.inbox}
        location={
          s.bot
            ? name
            : [data.worker || tr('设备离线'), s.branch, tr('轻量执行')].filter(Boolean).join(' · ')
        }
        rename={() => open({ type: 'rename' })}
        status={
          s.archived
            ? tr('已归档')
            : busy
              ? s.status === 'waiting'
                ? tr('排队中')
                : tr('执行中')
              : s.status === 'failed'
                ? tr('已中断')
                : s.bot
                  ? tr('就绪')
                  : tr('已完成')
        }
        tone={s.archived ? 'off' : busy ? 'busy' : s.status === 'failed' ? 'warn' : 'ok'}
        sync={!s.inbox && !s.codeVersion && !s.links[0]?.group ? () => open({ type: 'sync' }) : undefined}
        settings={s.agent && !s.archived ? () => open({ type: 'settings', id: s.id }) : undefined}
      >
        <button onClick={() => open({ type: 'rename' })}>
          <Pencil />
          {tr('重命名')}
        </button>
        <button onClick={() => act('update', { id: s.id, archived: !s.archived })}>
          <Archive />
          {s.archived ? tr('恢复会话') : tr('归档会话')}
        </button>
      </ThreadBar>
      <div className="chat-layout">
        <div className="chat">
          <div
            className="stream"
            ref={stream}
            data-update-thread={'local/' + s.id}
            data-update-blocked={busy}
            onScroll={(e) => {
              const el = e.currentTarget
              follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 80
            }}
          >
            <div className="turns">
              {!data.messages.length && (
                <div className="empty">
                  <Logo agent={s.agent} size={38} />
                  <h2>{name}</h2>
                  <p>
                    {s.bot || !s.project ? tr('有什么可以帮你的？') : tr('在 {0} 中开始编程', s.project)}
                  </p>
                  {s.bot && !s.archived && !s.inbox && <div ref={setStarters} />}
                </div>
              )}
              {data.messages.map((m, index) => (
                <Turn key={m.id} index={index} m={m} s={s} name={name} />
              ))}
              {s.bot &&
                !s.archived &&
                !s.inbox &&
                !s.groupRoom &&
                !s.links.length &&
                data.runtime &&
                data.me.id === 'admin' &&
                s.owner === 'admin' && <TaskFollowup key={s.id} source={s.id} />}
              {busy && (
                <div className="pending">
                  <LoaderCircle size={16} className="spin" />
                  <span role="status">
                    {s.progress.at(-1) ??
                      (s.status === 'waiting' ? tr('等待执行…') : name + tr(' 正在处理…'))}
                  </span>
                  {s.inbox && <Elapsed start={s.updated} />}
                  {s.activeRun && s.agent && (
                    <span className="run-label">
                      {modelName(s.agent, s.activeRun.model)} {tr('· 强度')}{' '}
                      {tr(effortNames[s.activeRun.effort])}
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>
          <Composer key={s.id} starters={starters} s={s} busy={busy} name={name} />
        </div>
        {detail && (
          <>
            <div className="shade inspector" onClick={() => showDetail(false)} />
            <Details s={s} name={name} close={() => showDetail(false)} />
          </>
        )}
      </div>
    </main>
  )
}
