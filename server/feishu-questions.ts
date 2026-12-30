import { z } from 'zod'
import type { AgentQuestion, QuestionAnswer } from '../shared.ts'
import { shareableApproval } from './runtime/steps.ts'

export type QuestionNotice = {
  questions: AgentQuestion[]
  answer: (answers: QuestionAnswer[] | null) => void
}

export function shareableQuestions(questions: AgentQuestion[]) {
  // Do not send attachments or truncate choices that the owner must compare in full.
  return (
    !questions.some((q) => q.options.some((o) => o.preview)) &&
    shareableApproval('提问', JSON.stringify(questions))
  )
}

function prompt(q: AgentQuestion, i: number, count: number) {
  const kind = !q.multiSelect
    ? ''
    : `（可多选，至少 ${q.min ?? 1} 项${q.max ? '，最多 ' + q.max + ' 项' : ''}）`
  const heading = [count > 1 ? '第 ' + (i + 1) + ' 题' : '', q.header].filter(Boolean).join(' · ')
  return [
    heading,
    q.question + kind,
    ...q.options.map((o, n) => n + 1 + '. ' + o.label + (o.description ? '  ·  ' + o.description : '')),
  ]
    .filter(Boolean)
    .join('\n')
}

function instructions(id: string, questions: AgentQuestion[]) {
  return [
    '复制下面一行，末尾加空格和答案，发到本话题。',
    '!answer ' + id,
    [
      questions.some((q) => q.options.length) && '用序号选择',
      questions.some((q) => q.multiSelect) && '多选用逗号隔开',
      questions.some((q) => q.custom) && '自填用 = 开头',
      questions.length > 1 && '每题一行',
    ]
      .filter(Boolean)
      .join('，') + '。',
    '要跳过全部问题，请复制下一行。',
    '!skip ' + id,
  ].join('\n')
}

export function questionText(id: string, questions: AgentQuestion[]) {
  return [
    '等待回答',
    ...questions.map((q, i) => prompt(q, i, questions.length)),
    instructions(id, questions),
  ].join('\n\n')
}

const plain = (content: string) => ({ tag: 'plain_text', content })
const paragraph = (content: string) => ({ tag: 'div', text: plain(content) })
const fieldKey = (id: string) => id.replaceAll('-', '').slice(0, 12)
function quick(questions: AgentQuestion[]) {
  const [q] = questions
  return (
    questions.length === 1 &&
    !q.multiSelect &&
    q.options.length > 0 &&
    q.options.length <= 4 &&
    q.options.every((o) => o.label.length <= 24 && !/[\r\n]/.test(o.label))
  )
}

export function questionElements(
  request: string,
  questions: AgentQuestion[],
  simple: boolean,
  privateChat = false,
) {
  if (simple) return [paragraph(questionText(request, questions))]
  const button = (label: string, choice: number | 'skip') => ({
    tag: 'button',
    text: plain(label),
    width: 'fill',
    type: 'default',
    behaviors: [{ type: 'callback', value: { egriQuestion: request, choice } }],
  })
  const key = fieldKey(request)
  const elements: object[] = []
  const fields: object[] = []
  const direct = quick(questions)
  questions.forEach((q, i) => {
    const title = paragraph(prompt(q, i, questions.length))
    if (direct) {
      elements.push(title, ...q.options.map((o, n) => button(o.label, n)))
    } else {
      fields.push(title)
      if (q.options.length)
        fields.push({
          tag: q.multiSelect ? 'multi_select_static' : 'select_static',
          name: 'p_' + key + '_' + i,
          required: !q.custom && q.min !== 0,
          width: 'fill',
          placeholder: plain(q.multiSelect ? '请选择，可多选' : '请选择'),
          options: q.options.map((o, n) => ({
            text: plain(n + 1 + '. ' + (o.label.length > 36 ? o.label.slice(0, 35) + '…' : o.label)),
            value: String(n + 1),
          })),
        })
    }
    if (q.custom)
      fields.push({
        tag: 'input',
        name: 't_' + key + '_' + i,
        width: 'fill',
        required: !q.options.length && q.min !== 0,
        max_length: 1000,
        placeholder: plain(q.options.length ? '其他答案，请在此填写' : '请输入回答'),
      })
  })
  if (fields.length)
    elements.push({
      tag: 'form',
      name: 'f_' + key,
      elements: [
        ...fields,
        {
          tag: 'button',
          type: 'primary',
          text: plain(direct ? '提交自填答案' : '提交回答'),
          form_action_type: 'submit',
          name: 's_' + key,
        },
      ],
    })
  elements.push(button('跳过提问', 'skip'))
  if (!privateChat)
    elements.push({
      tag: 'collapsible_panel',
      expanded: false,
      header: { title: plain('按钮无响应？查看文字回答方式') },
      elements: [paragraph(instructions(request, questions))],
    })
  return elements
}

const choiceValue = z.strictObject({
  egriQuestion: z.string().uuid(),
  choice: z.union([z.int().nonnegative(), z.literal('skip')]),
})
const selection = z
  .string()
  .regex(/^(?:[1-9]|1[0-2])$/)
  .transform((n) => Number(n) - 1)

// The original request defines both field names and legal indices. Do not accept
// a replacement question, option label, session ID or tool decision from a callback.
export function questionAction(
  request: string,
  questions: AgentQuestion[],
  action: Record<string, unknown> & { form_value?: Record<string, unknown> },
): QuestionAnswer[] | null | undefined {
  if (action.form_value == null) {
    const value = choiceValue.safeParse(action.value)
    if (!value.success || value.data.egriQuestion !== request) return
    if (value.data.choice === 'skip') return null
    if (!quick(questions)) return
    return [{ selected: [value.data.choice] }]
  }
  const key = fieldKey(request)
  if (action.name != null && action.name !== 's_' + key) return
  if (action.value != null && action.value !== '' && !z.strictObject({}).safeParse(action.value).success)
    return
  const data = action.form_value
  const allowed = new Set<string>()
  const answers = questions.map((q, i) => {
    const p = 'p_' + key + '_' + i
    const t = 't_' + key + '_' + i
    if (q.options.length && !quick(questions)) allowed.add(p)
    if (q.custom) allowed.add(t)
    const raw = data[p]
    const selected =
      raw == null || raw === ''
        ? []
        : q.multiSelect
          ? z.array(selection).max(12).parse(raw)
          : [selection.parse(raw)]
    const text = z.string().max(1000).nullish().parse(data[t])?.trim()
    return text ? { selected, text } : { selected }
  })
  if (Object.keys(data).some((k) => !allowed.has(k))) return
  return answers
}

export function textAnswers(body: string): QuestionAnswer[] | undefined {
  const answers: QuestionAnswer[] = []
  for (const line of body.trim().split(/\r?\n/)) {
    const input = line.trim()
    if (input.startsWith('=')) answers.push({ selected: [], text: input.slice(1).trim() })
    else {
      const result = z
        .array(selection)
        .max(12)
        .safeParse(input.split(/\s*[,，]\s*/))
      if (!result.success) return
      answers.push({ selected: result.data })
    }
  }
  return answers
}
