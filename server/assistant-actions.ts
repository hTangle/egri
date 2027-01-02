import { z } from 'zod'
import { nativeAgents, type AssistantAction, type Result } from '../shared.ts'
import type { SkillAction } from './assistant-skill-control.ts'
import { memoryIntent } from './memory-decision.ts'

export const developmentIntent = z.strictObject({
  egriTask: z.literal('develop'),
  project: z.string().min(1).max(240),
  agent: z.enum(nativeAgents),
  title: z.string().trim().min(1).max(240),
  acceptance: z.string().trim().min(1).max(500).optional(),
})

const ref = z.number().int().min(1)
export const taskIntent = z.discriminatedUnion('egriTask', [
  developmentIntent,
  z.strictObject({
    egriTask: z.literal('track'),
    title: z.string().trim().min(1).max(240),
    acceptance: z.string().trim().min(1).max(500).optional(),
  }),
  z.strictObject({ egriTask: z.literal('status'), ref: ref.optional() }),
  z.strictObject({ egriTask: z.enum(['pause', 'resume']), ref }),
])

const fact = z.string().trim().min(1).max(150)
export const note = z.strictObject({
  replaces: ref.optional(),
  merge: z.array(ref).min(2).max(8).optional(),
  title: z.string().trim().min(1).max(64),
  summary: z
    .union([
      z.string(),
      z
        .array(fact)
        .min(1)
        .max(6)
        .transform((lines) => lines.join('\n')),
    ])
    .pipe(z.string().trim().min(1).max(400)),
  decisions: z.array(fact).max(5).default([]),
  tasks: z.array(fact).max(5).default([]),
})
const mode = z.enum(['chat', 'thread']).optional()
const refs = z.array(z.int().positive()).max(8)
const definitions = {
  egri_memory: [memoryIntent, '管理本轮私聊记忆或标记引用。按记忆说明传 action 和对应字段，每轮至多一次。'],
  egri_task: [taskIntent, '仅本人管理跟踪事项。按本轮说明传 egriTask 等字段，工作台验权后回复。'],
  egri_privacy: [
    z.strictObject({ query: z.enum(['activity', 'configuration']) }),
    '请求工作台核验本人权限并私下展示近期工作动态或配置。只传 query。',
  ],
  egri_reply: [
    z.strictObject({
      action: z.enum(['reply', 'write']).default('reply'),
      replyMode: mode,
      discussion: z.boolean().optional(),
      citations: refs.optional(),
      insufficient: z.boolean().optional(),
    }),
    '设置本条回复的 replyMode、讨论引用或声明写入请求。仅明确要求改变外部状态时使用 write，只读实测、诊断和查询不申请写入。只传需要的字段，不传答复或收件人。',
  ],
  egri_participate: [
    z.discriminatedUnion('action', [
      z.strictObject({ action: z.literal('skip') }),
      z.strictObject({
        action: z.literal('reply'),
        participation: z.enum(['help', 'question', 'incident']),
        replyMode: mode,
      }),
    ]),
    '决定本轮是否主动参与群讨论。传 action 及相应 participation、replyMode，正文另行输出。',
  ],
  egri_topics: [
    z
      .strictObject({
        topics: z.array(note).max(3).default([]),
        forget: z
          .array(z.strictObject({ n: ref, evidence: z.string().trim().min(2).max(200) }))
          .max(8)
          .default([]),
      })
      .refine((v) => v.topics.length + v.forget.length > 0),
    '仅在完整 Markdown 答复之后，最后提议本范围的长期话题变更。topics 新增、replaces 更新或 merge 合并，forget 遗忘。',
  ],
  egri_sources: [
    z.strictObject({ action: z.enum(['code', 'reply', 'clarify']), references: refs }),
    '核对代码依据。传 action、references，禁止传路径或正文。',
  ],
} as const
export const markdown =
  '最终答复直接输出 Markdown，不包装成 JSON，不展示内部工具名、调用参数或控制字段。工具只按需调用。'
export const skillProtocol =
  markdown +
  ' 调用下述 egri_ 工具时使用 Skill，skill 写 local:工具名，args 传 JSON 字符串。只可使用本轮提供的工具。'

// Revalidate at consumption too. An independent worker cannot grant itself
// another capability or choose the identity, job, scope or destination.
export function validated<N extends AssistantAction>(result: Result, name: N) {
  if (result.error) return
  const input = result.assistantCalls?.[name]
  if (!input) return
  return definitions[name][0].safeParse(input).data as z.output<(typeof definitions)[N][0]> | undefined
}

// A call is only a proposal. No changes are committed until the surrounding
// turn succeeds, with its original authorizations and snapshot still current.
export function turnActions(
  names: AssistantAction[] = [],
  canReviseSources?: (selection: Record<string, unknown>) => boolean,
) {
  const calls: NonNullable<Result['assistantCalls']> = {}
  const tools: SkillAction[] = [...new Set(names)]
    .filter((name) => Object.hasOwn(definitions, name))
    .map((name) => {
      const [schema, description] = definitions[name]
      return {
        schema: {
          name,
          description,
          get inputSchema() {
            return { type: 'object', ...z.toJSONSchema(schema, { io: 'input', target: 'draft-7' }) }
          },
        },
        async call(value) {
          const data = schema.safeParse(value).data
          // Searches can continue after an initial selection. Only a fresh,
          // verified citation set may replace it. Side effects stay single-use.
          if (
            !data ||
            JSON.stringify(data).length > 8000 ||
            (calls[name] && !(name === 'egri_sources' && canReviseSources?.(data)))
          )
            throw Error('Invalid or repeated action')
          calls[name] = data
          return '本轮参数已接收，工作台在本轮结束时验权处理。不要宣称操作已经完成。直接用 Markdown 回答用户，不展示工具和参数。'
        },
      }
    })
  return {
    tools,
    // Only expose routing and evidence decisions to the streaming callback.
    preview: () => ({ egri_reply: calls.egri_reply, egri_sources: calls.egri_sources }),
    // Only these actions have an authoritative server receipt or no
    // outbound message. No model continuation is required for those.
    terminal: () =>
      !!(
        calls.egri_privacy ||
        calls.egri_task ||
        calls.egri_reply?.action === 'write' ||
        calls.egri_participate?.action === 'skip'
      ),
    finish(result: Result): Result {
      return !result.error && Object.keys(calls).length ? { ...result, assistantCalls: calls } : result
    },
  }
}
