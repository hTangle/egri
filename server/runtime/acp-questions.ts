import type { Channel, Frame } from './protocol.ts'
import { obj, str } from './protocol.ts'
import { validQuestions } from './questions.ts'

// Support the choice and free-text forms emitted by OpenCode's question tool.
// Don't collect credentials, launch URLs, or turn arbitrary forms into permissions.
export function acpQuestion(ch: Channel, key: string, p: Frame, reply: (value: Frame) => void) {
  const cancel = () => reply({ action: 'cancel' })
  const schema = obj(p.requestedSchema)
  if (!ch.question || p.mode !== 'form' || schema.type !== 'object' || !str(p.message)) return cancel()
  const fields = obj(schema.properties)
  const keys = Object.keys(fields)
  if (
    keys.length > 16 ||
    /password|passphrase|secret|token|api[_ -]?key|credential|private[_ -]?key|密码|密钥|令牌/i.test(
      JSON.stringify([p.message, fields]),
    )
  )
    return cancel()
  const names = keys.filter((name) => !name.endsWith('_custom') || !keys.includes(name.slice(0, -7)))
  const items = names.map((name) => {
    const f = obj(fields[name])
    if ((f.type !== 'string' && f.type !== 'array') || f.format || f.pattern || f.writeOnly) return
    const multiSelect = f.type === 'array'
    const options = multiSelect ? obj(f.items).anyOf : f.oneOf
    if (!Array.isArray(options) && (multiSelect || f.enum || f.anyOf || options !== undefined)) return
    const customKey = name + '_custom'
    const other = obj(fields[customKey])
    if (
      keys.includes(customKey) &&
      (other.type !== 'string' || other.format || other.pattern || other.writeOnly)
    )
      return
    const choices = (Array.isArray(options) ? options : []).map(obj)
    if (choices.some((o) => !str(o.const))) return
    const question = str(f.title) || str(p.message)
    return {
      name,
      choices,
      customKey,
      view: {
        header: question === p.message ? undefined : str(p.message),
        question: question + (str(f.description) ? '\n' + str(f.description) : ''),
        options: choices.map((o) => ({
          label: str(o.title) || str(o.const),
          description: str(o.description),
        })),
        multiSelect,
        custom: !choices.length || !!other.type,
        min: f.minItems,
        max: f.maxItems,
      },
    }
  })
  const questions = validQuestions(items.map((item) => item?.view))
  if (!questions) return cancel()
  ch.question(
    key,
    'question',
    questions,
    (answers) => {
      if (!answers) return cancel()
      const content: Frame = Object.create(null)
      answers.forEach(({ selected, text }, i) => {
        const { name, choices, customKey } = items[i]!
        const values = selected.map((index) => choices[index].const)
        if (values.length) content[name] = questions[i].multiSelect ? values : values[0]
        if (text) content[choices.length ? customKey : name] = text.trim()
      })
      reply({ action: 'accept', content })
    },
    str(p.toolCallId),
  )
}
