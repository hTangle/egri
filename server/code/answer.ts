import { z } from 'zod'
import { parseEnvelope, containsControl } from '../reply-envelope.ts'
import { hasToolMarkup } from '../tool-markup.ts'
import { replyMode, chooseReply } from '../group-reply.ts'
import type { evidence } from './repository-search.ts'

type Sources = Awaited<ReturnType<typeof evidence>>['sources']

export function numbered(sources: Sources) {
  let id = 0
  return sources.map((s) => ({ ...s, passages: s.passages.map((p) => ({ ...p, id: ++id })) }))
}

export function answerFormat(automatic: boolean) {
  return [
    '先判断当前问题是否真的需要查代码。检索结果只是候选，逐一核对内容，不要因名称相似就引用。只输出一个 JSON 对象。',
    '依据源码回答用 {"action":"code","answer":"答复","references":[1]}，references 只填直接支持结论的 passages 中的整数 id。文件、行号和版本由工作台添加。',
    '资料不足用 {"action":"clarify","answer":"需补充的问题","references":[]}。普通问题用 {"action":"reply","answer":"普通答复","references":[]}。这两种情况不要提及候选仓库或断言其实现。',
    '跨仓库接口要核对调用方、请求路径、方法和服务端实现。路径同名只能作为线索，证据无法连通时明确指出缺少哪一端。',
    '跨仓库和版本比较时，每一份指定快照都要引用对应编号，明确区分已核实的差异、关联调用和无法验证的推断。不能把一个版本的实现套到另一个版本。',
    automatic ? chooseReply : '',
  ]
    .filter(Boolean)
    .join('\n')
}

const decision = z.object({
  action: z.enum(['code', 'reply', 'clarify']),
  answer: z.string().trim().min(1).max(32000),
  references: z.array(z.int().positive()).max(8).nullish(),
  replyMode,
})

// Model-supplied paths, repositories and line numbers never become reference links.
export function selectReferences(raw: string, sources: ReturnType<typeof numbered>) {
  const parsed = decision.safeParse(parseEnvelope(raw)).data
  if (!parsed || containsControl(parsed.answer) || hasToolMarkup(parsed.answer)) return
  const selected = new Set(parsed.references ?? [])
  if ((parsed.action === 'code') !== !!selected.size) return
  const cited = sources
    .map((s) => ({ ...s, passages: s.passages.filter((p) => selected.has(p.id)) }))
    .filter((s) => s.passages.length)
  if (cited.reduce((n, s) => n + s.passages.length, 0) !== selected.size) return
  return { answer: parsed.answer, replyMode: parsed.replyMode, cited }
}
