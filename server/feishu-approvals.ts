import type { Client } from '@larksuiteoapi/node-sdk'
import { z } from 'zod'
import type { TopicAddress } from './platforms.ts'
import { questionAction, questionElements, type QuestionNotice } from './feishu-questions.ts'

export type ApprovalNotice = {
  direct?: boolean
  request: string
  sender: string
  label: string
  tool: string
  hint?: string
  launch?: {
    button: string
    busy?: boolean
    view: () => {
      label: string
      recommendation: string
      hint: string
      alternatives: { key: string; name: string }[]
    }
    select: (key: string) => void
    failed: () => void
  }
  args?: string
  question?: QuestionNotice
  signal: AbortSignal
  decide: (allow: boolean, cardId: string) => Promise<void | 'busy'>
  tracked?: (id: string) => void
  decided?: (id: string, result: ApprovalResult) => void
  updated?: (id: string) => void
}
type Messages = Pick<Client['im']['message'], 'patch'>
type Entry = { notice: ApprovalNotice; chat: string; layout: CardLayout; patch?: Promise<void> }
const busy = '项目有任务正在执行，本次未启动。请等它结束后在本卡有效期内再次确认。'
const action = z.object({
  operator: z.object({ open_id: z.string().min(1) }),
  context: z.object({ open_message_id: z.string().min(1), open_chat_id: z.string().min(1) }),
  action: z.looseObject({
    tag: z.literal('button'),
    form_value: z
      .record(z.string(), z.unknown())
      .nullish()
      .transform((v) => (v && Object.keys(v).length ? v : undefined)),
  }),
})
const approvalValue = z.union([
  z.strictObject({ egriApproval: z.string().uuid(), decision: z.enum(['allow', 'reject']) }),
  z.strictObject({
    egriApproval: z.string().uuid(),
    decision: z.literal('switch'),
    agent: z.string().max(32),
  }),
])
const plain = (content: string) => ({ tag: 'plain_text', content })
const column = (element: object) => ({ tag: 'column', width: 'weighted', weight: 1, elements: [element] })
const row = (...elements: object[]) => ({
  tag: 'column_set',
  flex_mode: 'none',
  horizontal_spacing: '8px',
  columns: elements.map(column),
})
const states = {
  allowed: ['已允许一次', 'green'],
  rejected: ['已拒绝', 'red'],
  expired: ['审批超时，已拒绝', 'grey'],
  closed: ['审批已失效', 'grey'],
  answered: ['已回答', 'green'],
  skipped: ['已跳过', 'grey'],
  withdrawn: ['提问已失效', 'grey'],
}
export type ApprovalResult = keyof typeof states

export type CardLayout = 'standard' | 'simple'

export function approvalCard(
  notice: Pick<
    ApprovalNotice,
    'args' | 'request' | 'tool' | 'label' | 'hint' | 'question' | 'direct' | 'launch'
  >,
  result?: ApprovalResult,
  layout: CardLayout = 'standard',
) {
  const { args, request, tool } = notice
  const launch = notice.launch
  const view = launch?.view()
  const label = view?.label ?? notice.label
  if (notice.question || result === 'answered' || result === 'skipped' || result === 'withdrawn') {
    const [title, template] = result ? states[result] : ['等待回答', 'blue']
    return JSON.stringify({
      schema: '2.0',
      config: { update_multi: true, width_mode: 'default', enable_forward: false },
      header: { template, title: plain(title), subtitle: plain(label) },
      body: {
        elements: result
          ? [{ tag: 'div', text: plain('此提问已结束，无需再次操作。') }]
          : questionElements(request, notice.question!.questions, layout === 'simple', notice.direct),
      },
    })
  }
  const [status, template] = result ? states[result] : ['等待审批', 'orange']
  const button = (allow: boolean) => ({
    tag: 'button',
    text: plain(allow ? '允许一次' : '拒绝'),
    width: 'fill',
    type: allow ? 'primary_filled' : 'danger',
    behaviors: [
      {
        type: 'callback',
        value: { egriApproval: notice.launch?.button ?? request, decision: allow ? 'allow' : 'reject' },
      },
    ],
  })
  const commands = [...(args ? ['!approve ' + request] : []), '!reject ' + request]
  const hidden = result ? '请求参数已隐藏。' : '参数过长或涉及敏感内容，请在网页核对。此处只能拒绝。'
  const simple = layout === 'simple'
  const details = { tag: 'div', text: plain(args ?? hidden) }
  // Feishu rejects the entire card if a column has unsupported decoration (e.g. corner_radius).
  const elements: object[] = [
    simple
      ? details
      : {
          tag: 'column_set',
          flex_mode: 'none',
          columns: [{ ...column(details), background_style: 'grey-50', padding: '12px' }],
        },
  ]
  if (!result) {
    if (view && launch) {
      elements.push(
        { tag: 'div', text: plain(view.recommendation) },
        { tag: 'div', text: plain(view.hint) },
      )
      const choices = view.alternatives.map(({ key, name }) => ({
        tag: 'button',
        text: plain('换为 ' + name),
        width: 'fill',
        type: 'default',
        behaviors: [
          { type: 'callback', value: { egriApproval: launch.button, decision: 'switch', agent: key } },
        ],
      }))
      if (choices.length) elements.push(row(...choices))
    }
    if (launch?.busy) elements.unshift({ tag: 'div', text: plain(busy) })
    const buttons = [...(args ? [button(true)] : []), button(false)]
    if (simple) elements.push(...buttons)
    else elements.push(row(...buttons))
    if (notice.hint) elements.push({ tag: 'div', text: plain(notice.hint) })
    if (!simple && !notice.direct)
      elements.push({
        tag: 'collapsible_panel',
        expanded: false,
        header: { title: plain('按钮无响应？复制指令到本话题') },
        elements: commands.map((text) => ({ tag: 'div', text: plain(text) })),
      })
  }
  if (result && notice.hint && !notice.launch) elements.push({ tag: 'div', text: plain(notice.hint) })
  return JSON.stringify({
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default', enable_forward: false },
    header: { template, title: plain(status + ' · ' + tool), subtitle: plain(label) },
    body: { direction: 'vertical', vertical_spacing: '12px', elements },
  })
}

// Bound to one connected application. Neither the target nor the tool arguments
// are taken from the button's value. A decision is consumed by the live Turn.
export class FeishuApprovals {
  private pending = new Map<string, Entry>()
  private api: Messages
  private connection: AbortSignal
  constructor(api: Messages, connection: AbortSignal) {
    this.api = api
    this.connection = connection
    connection.addEventListener('abort', () => this.pending.clear(), { once: true })
  }
  track(to: Pick<TopicAddress, 'chat'>, id: string, notice: ApprovalNotice, layout: CardLayout) {
    if (this.connection.aborted) return
    const entry: Entry = { notice, chat: to.chat, layout }
    notice.tracked?.(id)
    const close = () => {
      this.pending.delete(id)
      const reason = notice.signal.reason as ApprovalResult
      const result = notice.question && reason === 'closed' ? 'withdrawn' : reason
      notice.decided?.(id, result)
      if (this.connection.aborted) return
      const content = approvalCard(notice, result, layout)
      // Acknowledge the callback without waiting for a separate message edit.
      void Promise.resolve(entry.patch)
        .then(() => this.api.patch({ path: { message_id: id }, data: { content } }))
        .then((res) => {
          if (res.code) throw Error()
          if (!this.connection.aborted) notice.updated?.(id)
        })
        .catch(() => console.warn('飞书审批卡状态更新失败，旧按钮已失效'))
    }
    if (notice.signal.aborted) return close()
    this.pending.set(id, entry)
    notice.signal.addEventListener('abort', close, { once: true })
  }
  async click(raw: unknown) {
    const stale = { toast: { type: 'warning', content: '请求已失效、已处理或无权操作。' } }
    const event = action.safeParse(raw)
    if (!event.success || this.connection.aborted) return stale
    const { operator, context, action: input } = event.data
    const entry = this.pending.get(context.open_message_id)
    if (!entry || entry.patch || entry.chat !== context.open_chat_id) return stale
    const { notice } = entry
    if (notice.signal.aborted || notice.sender !== operator.open_id) return stale
    if (notice.question) {
      try {
        const answers = questionAction(notice.request, notice.question.questions, input)
        if (answers === undefined) return stale
        notice.question.answer(answers)
        return { toast: { type: 'success', content: answers ? '已回答' : '已跳过' } }
      } catch {
        return {
          toast: { type: 'warning', content: '未提交。请检查题目、选项数量和填写内容，或回工作台核对。' },
        }
      }
    }
    const parsed = approvalValue.safeParse(input.value)
    if (!parsed.success || input.form_value != null) return stale
    const value = parsed.data
    const allow = value.decision === 'allow'
    if ((notice.launch?.button ?? notice.request) !== value.egriApproval || (allow && !notice.args))
      return stale
    try {
      const id = context.open_message_id
      const switching = value.decision === 'switch'
      if (switching) {
        if (!notice.direct || !notice.launch || !notice.args) return stale
        notice.launch.select(value.agent)
      }
      if ((switching || (await notice.decide(allow, id)) === 'busy') && notice.launch) {
        if (this.pending.get(id) !== entry || this.connection.aborted) return stale
        const content = approvalCard(notice, undefined, entry.layout)
        entry.patch = Promise.resolve(entry.patch)
          .then(() => this.api.patch({ path: { message_id: id }, data: { content } }))
          .then((res) => {
            if (res.code) throw Error()
          })
          .catch(() => {
            if (!this.connection.aborted && this.pending.get(id) === entry) notice.launch?.failed()
          })
          .finally(() => {
            entry.patch = undefined
          })
        if (switching)
          return { toast: { type: 'success', content: '已更换 Agent，核对原卡后再批准启动。' } }
        return { toast: { type: 'warning', content: busy } }
      }
      return { toast: { type: 'success', content: allow ? '已允许一次' : '已拒绝' } }
    } catch {
      return stale
    }
  }
}
