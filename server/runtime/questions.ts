import { z } from 'zod'
import type { AgentQuestion, QuestionAnswer } from '../../shared.ts'
import { ensure } from '../hub.ts'
import { credential } from './steps.ts'
import type { Channel, Frame } from './protocol.ts'
import { obj, str } from './protocol.ts'

const text = z.string().min(1).max(4096)
const choice = z.object({ label: text, description: z.string().optional(), preview: z.string().optional() })
const group = z
  .array(
    z.object({
      header: z.string().optional(),
      question: text,
      options: z.array(choice).max(12),
      multiSelect: z.boolean(),
      custom: z.boolean(),
      min: z.int().nonnegative().optional(),
      max: z.int().positive().optional(),
    }),
  )
  .min(1)
  .max(8)

export const answerRequest = z.strictObject({
  op: z.literal('answer'),
  id: z.string().uuid(),
  request: z.string().uuid(),
  answers: z
    .array(z.strictObject({ selected: z.array(z.int().nonnegative()).max(12), text: text.optional() }))
    .min(1)
    .max(8)
    .nullable(),
})

export function validQuestions(input: unknown) {
  const result = group.safeParse(input)
  if (!result.success) return
  const questions = result.data
  const encoded = JSON.stringify(questions)
  if (encoded.length > 32000 || credential.test(encoded)) return
  for (const q of questions) {
    if (!q.question.trim() || (!q.options.length && !q.custom)) return
    if (
      q.options.some((o) => !o.label.trim()) ||
      new Set(q.options.map((o) => o.label)).size !== q.options.length
    )
      return
    if (!q.multiSelect && (q.min !== undefined || q.max !== undefined)) return
    if ((q.min ?? 1) > Math.min(q.max ?? Infinity, q.options.length + (q.custom ? 1 : 0))) return
  }
  return questions
}

// The browser sends indices, never a replacement tool input or a native request ID.
export function validateAnswers(questions: AgentQuestion[], answers: QuestionAnswer[]) {
  ensure(answers.length === questions.length, '请回答全部问题')
  questions.forEach((q, i) => {
    const { selected, text } = answers[i]
    ensure(
      new Set(selected).size === selected.length &&
        selected.every((n) => Number.isInteger(n) && n >= 0 && n < q.options.length),
      '选项无效',
    )
    ensure(
      text === undefined || (q.custom && text.trim() && !credential.test(text)),
      '请检查补充内容，不要输入密钥或凭据',
    )
    const count = selected.length + (text ? 1 : 0)
    ensure(
      count >= (q.min ?? 1) && count <= (q.max ?? (q.multiSelect ? q.options.length + 1 : 1)),
      '请按要求选择答案',
    )
  })
}

function values(q: AgentQuestion, a: QuestionAnswer) {
  return [...a.selected.map((i) => q.options[i].label), ...(a.text ? [a.text.trim()] : [])]
}

export function claudeQuestion(
  ch: Channel,
  key: string,
  input: Frame,
  callId: string,
  reply: (answers?: Record<string, string>) => void,
) {
  const rows = Array.isArray(input.questions) ? input.questions.map(obj) : []
  const questions = validQuestions(
    rows.map(({ header, question, options, multiSelect }) => ({
      header,
      question,
      options,
      multiSelect: multiSelect ?? false,
      custom: true,
    })),
  )
  if (!ch.question || !questions || new Set(questions.map((q) => q.question)).size !== questions.length)
    return reply()
  ch.question(
    key,
    'AskUserQuestion',
    questions,
    (answers) =>
      reply(
        answers &&
          Object.fromEntries(questions.map((q, i) => [q.question, values(q, answers[i]).join(', ')])),
      ),
    callId,
  )
}

export function codexQuestion(ch: Channel, key: string, p: Frame, reply: (result: Frame) => void) {
  const rows = Array.isArray(p.questions) ? p.questions.map(obj) : []
  const ids = rows.map((r) => str(r.id))
  const questions = validQuestions(
    rows.map((q) => ({
      header: q.header,
      question: q.question,
      options: q.options ?? [],
      multiSelect: false,
      custom: q.isOther === true || !Array.isArray(q.options) || !q.options.length,
    })),
  )
  if (
    !ch.question ||
    !questions ||
    !str(p.itemId) ||
    rows.some((q) => q.isSecret) ||
    ids.some((id) => !id) ||
    new Set(ids).size !== ids.length
  )
    return reply({ answers: {} })
  ch.question(
    key,
    'request_user_input',
    questions,
    (answers) =>
      reply({
        answers: answers
          ? Object.fromEntries(questions.map((q, i) => [ids[i], { answers: values(q, answers[i]) }]))
          : {},
      }),
    str(p.itemId),
  )
}
