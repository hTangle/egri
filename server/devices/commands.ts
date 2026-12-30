import { z } from 'zod'
import { keyId } from './protocol.ts'

const uuid = z.string().uuid()
const id = keyId
const run = { session: id, turn: uuid }
const text = z.string().trim().min(1).max(32000)
const question = z.strictObject({
  header: z.string().optional(),
  question: z.string(),
  options: z.array(
    z.object({ label: z.string(), description: z.string().optional(), preview: z.string().optional() }),
  ),
  multiSelect: z.boolean(),
  custom: z.boolean(),
  min: z.number().optional(),
  max: z.number().optional(),
})
export const command = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('watch'), session: id }),
  z.strictObject({ op: z.literal('older'), session: id, before: z.number().int().positive() }),
  z.strictObject({
    op: z.literal('send'),
    session: id.optional(),
    agent: z.enum(['claude', 'opencode', 'codex']),
    text,
    job: uuid,
  }),
  z.strictObject({ op: z.literal('abort'), ...run }),
  z.strictObject({ op: z.literal('decide'), ...run, request: uuid, allow: z.boolean() }),
  z.strictObject({
    op: z.literal('answer'),
    ...run,
    request: uuid,
    answers: z
      .array(z.strictObject({ selected: z.array(z.number().int()), text: text.optional() }))
      .nullable(),
  }),
])
export const target = z.strictObject({
  peer: id,
  project: id,
  revision: z.number().int().positive(),
  epoch: uuid,
})
export const call = z.strictObject({
  type: z.literal('call'),
  key: uuid,
  project: id,
  revision: z.number().int().positive(),
  action: command,
})
export const cancel = z.strictObject({ type: z.literal('unsubscribe'), key: uuid })
export const line = z.strictObject({
  id: z.string().min(1).max(512),
  role: z.enum(['user', 'agent', 'tool', 'error']),
  text: z.string().max(300000),
  time: z.number(),
  live: z.boolean().optional(),
})
const approval = z.strictObject({
  id: uuid,
  tool: z.string(),
  args: z.string(),
  questions: z.array(question).optional(),
})
export const page = z.strictObject({ rows: z.array(line), before: z.number().optional() })
export const snapshot = page.extend({
  live: z.array(line),
  running: z.boolean(),
  turn: uuid.optional(),
  approvals: z.array(approval),
  localApproval: z.boolean(),
  writable: z.boolean(),
  model: z.string().max(124),
})
export const payload = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('snapshot'), data: snapshot }),
  z.strictObject({ kind: z.literal('partial'), line }),
  z.strictObject({ kind: z.literal('older'), data: page }),
  z.strictObject({ kind: z.literal('accepted'), session: id, repeated: z.boolean().optional() }),
  z.strictObject({ kind: z.literal('error'), error: z.string().max(300) }),
])
export const reply = z.strictObject({ type: z.literal('reply'), key: uuid, payload })
export type Action = z.infer<typeof command>
export type Target = z.infer<typeof target>
export type Call = z.infer<typeof call>
export type Payload = z.infer<typeof payload>
export type DeviceLine = z.infer<typeof line>
export type DeviceSnapshot = z.infer<typeof snapshot>
export function requiresExecution(a: Action) {
  return a.op !== 'watch' && a.op !== 'older'
}
