import { transient } from './feishu-outbox.ts'
import { credential, shareableText } from './runtime/steps.ts'
import { safeContent } from './assistant-content.ts'
import { hasToolMarkup } from './tool-markup.ts'
import { containsControl } from './reply-envelope.ts'
import { standaloneAnswer } from './memory-decision.ts'
import { pathInPreview } from './assistant-paths.ts'
import { privateOutput } from './bot-privacy.ts'
import type { Bot } from '../shared.ts'
import type { StreamCard } from './feishu-stream.ts'

// Only the first JSON string can be previewed, never a later key or the
// surrounding object. An incomplete escape waits for another chunk.
export function answerDraft(raw: string) {
  const match = /^\s*(?:```json\s*)?\{\s*"answer"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(raw)
  if (!match) return
  try {
    const text = JSON.parse('"' + match[1] + '"') as string
    if (text.length < 24 || /[<>｜]|&lt;|\bDSML\b/i.test(text)) return
    return standaloneAnswer(text)
  } catch {
    return
  }
}
export type PreviewMode = 'answer' | 'plain' | 'count'
const progressInterval = 10000
type ActivePhase = 'waiting' | 'running' | 'retrying' | 'throttled'
export const failureNotices = {
  toolProtocol: '模型把工具请求作为正文返回，工作台未执行这段文字。请重新提问。',
  stopped: '本次处理已停止。',
  failed: '暂时无法完成这次请求，请稍后重试。',
  format: '这次没能生成可用的答复，请重新提问。',
  connection: '暂时无法连接模型服务，请检查网络或本机代理后重试。',
  timeout: '处理超时，请稍后重试。',
  configuredIdle: '等待模型输出或工具进展已达到配置的时限，已停止本轮，未自动重发。',
  assistantIdle: '连续 30 分钟没有新的模型输出或工具进展，已停止本轮，未自动重发。',
  reviewIdle: 'MR 评审在设定的时间内没有新的模型输出或工具进展，已停止，未自动重发。',
  limited: '模型服务限流，本次请求未完成，请稍后重试。',
  image: '图片读取失败，请检查图片格式、大小和飞书消息资源权限后重新发送。',
}
export type FailurePhase = keyof typeof failureNotices
type FinalPhase = 'done' | FailurePhase
export type ReplyView = {
  stream?: StreamCard
  repository?: boolean
  phase: ActivePhase | FinalPhase
  seconds: number
  answer?: string
  draft?: string
  checkedDraft?: string
  generated?: number
}
export type TurnReaction = {
  readonly received: boolean
  // Omit the completion guard on failure, cancellation or loss of access.
  settle: (canComplete?: () => boolean) => void
}
export class CardEditRejected extends Error {}
export type ProgressReceipt = {
  stream?: StreamCard
  saveStream?: (state: StreamCard) => void
  uuid: string
  cardId?: string
  reactionId?: string
  save: (key: 'cardId' | 'reactionId', id: string) => void
}
export type ProgressPort = {
  confirmed?: (id: string, answer: string, seconds: number, stream: boolean) => Promise<boolean>
  readonly stream?: StreamCard
  readonly messageId?: string
  update?: (id: string, view: ReplyView) => Promise<void>
  signal: AbortSignal
  react?: (messageId: string) => TurnReaction
  render: (view: ReplyView) => Promise<void>
}

// One handle per accepted turn. Serialize edits so a heartbeat cannot overtake the answer.
export class ReplyProgress {
  private repository: boolean
  private port: ProgressPort
  private state: () => ActivePhase | undefined
  private started = Date.now()
  private timer?: NodeJS.Timeout
  private pending?: Promise<void>
  private visible = false
  private ended = false
  private broken = false
  private uncertain = false
  private reaction?: TurnReaction
  private moved = false
  private shared = false
  private previewed = false
  private draft = ''
  private prefix = ''
  private generated = 0
  private lastEdit = 0
  private sent = 0
  private allowStream?: () => boolean
  private hidden = false
  // Shared text is irrevocable. Never carry a tool preamble into the answer.
  // Release only complete lines/sentences after the caller's evidence checks.
  sharedText(delta: string, allowed: () => boolean, bot: Bot, preview: boolean, names?: Iterable<string>) {
    if (this.ended || this.broken || this.port.signal.aborted) return
    this.shared = true
    if (names && preview && !this.hidden) {
      const text = (this.draft + delta).toLowerCase()
      this.hidden = Array.from(names).some((name) => text.includes(name.toLowerCase()))
    }
    if (!preview) {
      this.draft = ''
      this.generated += Array.from(delta).length
      this.allowStream = allowed
      this.queueEdit()
      return
    }
    this.stream(delta, 'plain', allowed, bot)
  }
  private editDelay() {
    // A short answer can arrive entirely between two count updates. Let the
    // first complete sentence replace the counter sooner, then batch as usual.
    const first = this.shared && !this.previewed && /[。！？\n]|[.!?]\s/u.test(this.draft)
    return Math.max(0, this.lastEdit + (first ? 400 : 1200) - Date.now())
  }
  private queueEdit() {
    if (!this.ended && !this.broken && !this.pending && this.generated !== this.sent)
      this.schedule(this.editDelay())
  }
  stream(delta: string, mode: PreviewMode, allowed: () => boolean, bot?: Bot) {
    if (!delta || this.ended || this.broken || this.port.signal.aborted) return
    this.generated += Array.from(delta).length
    this.allowStream = allowed
    if (mode === 'answer' && !this.hidden) {
      this.prefix = (this.prefix + delta).slice(0, 3000)
      this.draft = answerDraft(this.prefix) ?? ''
    } else if (
      mode === 'count' ||
      this.hidden ||
      this.draft.length + delta.length > 2600 ||
      /[<>{}｜]|&lt;|\bDSML\b|\b(?:memory|tool_use|tool_calls)\b/i.test(this.draft + delta) ||
      credential.test(this.draft + delta)
    ) {
      this.hidden = true
      this.draft = ''
    } else this.draft += delta
    if (
      this.draft &&
      (pathInPreview(this.draft) ||
        privateOutput(this.draft, bot) ||
        /\b(?:auto|group)\//i.test(this.draft))
    ) {
      this.hidden = true
      this.draft = ''
    }
    this.queueEdit()
  }
  constructor(
    port: ProgressPort,
    state: () => ActivePhase | undefined,
    messageId?: string,
    started?: number,
    kind: 'chat' | 'repository' = 'chat',
  ) {
    this.repository = kind === 'repository'
    if (started !== undefined) this.started = started
    this.port = port
    this.state = state
    if (messageId) this.reaction = port.react?.(messageId)
    this.schedule(500)
  }
  private schedule(ms: number) {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.pending = this.pulse()
        .catch(() => {
          this.broken = true
        })
        .finally(() => {
          this.pending = undefined
        })
    }, ms)
    this.timer.unref()
  }
  private async render(phase: ReplyView['phase'], answer?: string, checkedDraft?: string) {
    const seconds = Math.floor((Date.now() - this.started) / 1000)
    // Stop heartbeats after timeout. Durable final edits have their own
    // retry budget and always target the previously confirmed card ID.
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Error('timeout')), 4000)
      timer.unref()
    })
    try {
      const live =
        phase === 'running' && this.generated
          ? {
              generated: this.generated,
              draft: this.shared ? undefined : this.draft || undefined,
              checkedDraft,
            }
          : {}
      await Promise.race([
        this.port.render({
          phase,
          seconds,
          answer,
          ...live,
          ...(this.repository ? { repository: true } : {}),
        }),
        timeout,
      ])
      this.visible = true
    } catch (error) {
      this.uncertain = phase === 'done' && transient(error)
      this.broken = true
    } finally {
      clearTimeout(timer)
    }
  }
  private async pulse() {
    if (this.ended || this.port.signal.aborted) return
    const phase = this.state()
    if (!phase) return this.settle()
    if (this.allowStream && !this.allowStream()) return this.stop()
    // A visible receipt is sufficient for short questions. Keep the elapsed
    // card for long tasks and as a fallback when reactions are unavailable.
    const remaining = progressInterval - (Date.now() - this.started)
    if (!this.generated && this.reaction?.received && remaining > 0) return this.schedule(remaining)
    this.sent = this.generated
    this.lastEdit = Date.now()
    let checkedDraft: string | undefined
    if (this.shared && this.draft) {
      const snapshot = this.draft
      const complete = snapshot.match(/^[\s\S]*(?:[。！？\n]|[.!?](?=\s))/u)?.[0].trimEnd()
      if (
        complete &&
        !containsControl(snapshot) &&
        !hasToolMarkup(snapshot) &&
        shareableText('preview', snapshot) &&
        (await safeContent(snapshot)) &&
        this.draft.startsWith(snapshot)
      )
        checkedDraft = complete
      if (this.ended || this.port.signal.aborted) return
      if (!this.state() || !this.allowStream?.()) return this.settle()
    }
    await this.render(phase, undefined, checkedDraft)
    if (checkedDraft) this.previewed = true
    if (!this.ended && !this.broken)
      this.schedule(this.sent === this.generated ? progressInterval : this.editDelay())
  }
  stop() {
    this.ended = true
    clearTimeout(this.timer)
  }
  settle(canComplete?: () => boolean) {
    this.stop()
    this.reaction?.settle(canComplete)
  }
  // A reply card cannot be relocated. Never patch a parent quote with an
  // answer destined for a newly chosen thread, including after outbox replay.
  moveToThread() {
    this.moved = true
  }
  get target() {
    if (this.moved) return
    const id = this.port.messageId
    if (id && this.port.update)
      return {
        id,
        seconds: Math.floor((Date.now() - this.started) / 1000),
        ...(this.port.stream ? { stream: { ...this.port.stream } } : {}),
      }
  }
  // A durable card uses the first part of the outbox. Legacy ports render here.
  async finish(
    phase: FinalPhase,
    allowed: () => boolean,
    parts: string[],
    beforeEdit?: (target?: { id: string; seconds: number; stream?: StreamCard }) => void,
  ) {
    this.stop()
    await this.pending
    if (this.port.signal.aborted || !allowed()) return
    const target = this.target
    if (phase === 'done' && target && beforeEdit) {
      beforeEdit(target)
      return parts
    }
    if (this.broken || (!this.visible && phase === 'done')) return parts
    if (this.moved) {
      if (this.visible) await this.render('done', '答复转到本条消息的话题中。')
      return parts
    }
    const answer = phase === 'done' ? parts[0] : undefined
    beforeEdit?.()
    await this.render(phase, answer)
    if (this.port.signal.aborted || this.uncertain) return
    if (this.broken) return parts
    return answer ? parts.slice(1) : []
  }
}
