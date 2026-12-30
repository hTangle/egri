import { markdownExcerpt, reportLead } from '../feishu-markdown.ts'
import { compareFindings, type EvidenceCheck } from './analysis-evidence.ts'
import { remoteAgents } from '../../shared.ts'
import type { NativeAgent } from './protocol.ts'

export type Worker = { agent: NativeAgent; focus: string; after?: NativeAgent[] }
export type Batch = {
  ids: string[]
  index: number
  focus: string
  after?: NativeAgent[]
  revision?: string
  proof?: EvidenceCheck
  attempts?: string[]
  decision?: import('./cross-review.ts').Decision
  followup?: boolean
  pendingReport?: boolean
  skippedReview?: boolean
}

export function analysisPlan(
  agent: NativeAgent,
  parallel?: { focus: string; others: Worker[] },
): Worker[] | undefined {
  if (!parallel) return
  const workers = [{ agent, focus: parallel.focus }, ...parallel.others]
  if (
    new Set(workers.map((w) => w.agent)).size !== workers.length ||
    new Set(workers.map((w) => w.focus.toLowerCase().replace(/\s+/g, ''))).size !== workers.length
  )
    throw Error('请为不同 Agent 指定独立问题')
  const earlier = new Set<NativeAgent>()
  for (const worker of workers as Worker[]) {
    if (
      worker.after &&
      (new Set(worker.after).size !== worker.after.length || worker.after.some((a) => !earlier.has(a)))
    )
      throw Error('依赖只能指向计划中排在前面的不同 Agent')
    earlier.add(worker.agent)
  }
  return workers
}

type Report = Worker & {
  result?: string
  answer?: string
  proof?: EvidenceCheck
  followup?: boolean
  skippedReview?: boolean
  decision?: Batch['decision']
}

// Only use already checked child output. Exact repeats can share one conclusion.
// Keep differing claims attributed, even where they cite the same line.
export function analysisSummary(items: Report[]) {
  const complete = items.filter((item) => item.answer).length
  const conclusions = new Map<string, string[]>()
  const details: string[] = []
  const reviewer = (i: Report) =>
    (i.followup ? '交叉复核 · ' : i.after?.length ? '综合复核 · ' : '') + remoteAgents[i.agent]
  const ordered = items.slice().sort((a, b) => (b.after?.length ?? 0) - (a.after?.length ?? 0))
  for (const item of ordered) {
    const { focus, answer, result } = item
    const name = reviewer(item)
    const title = name + ' · ' + focus
    if (!answer) {
      const status =
        result === 'interrupted'
          ? '已中断，未重跑'
          : result === 'done'
            ? '无可安全展示的内容'
            : result === 'revoked'
              ? '已撤权'
              : '分析未完成'
      details.push(title + '\n' + status)
      continue
    }
    const conclusion = reportLead(answer)
    if (conclusion) {
      const authors = conclusions.get(conclusion) ?? []
      authors.push(name)
      conclusions.set(conclusion, authors)
    }
    const request = item.decision
    const question =
      request?.reviewer && request.question
        ? '\n请 ' + remoteAgents[request.reviewer] + ' 复核的疑点 · ' + request.question
        : ''
    const body = conclusion ? answer.replace(/^[^\n]*\n*/, '') : answer
    details.push(
      title + question + (body ? '\n\n' + markdownExcerpt(body, 420, '…（完整结果见工作台）') : ''),
    )
  }
  return [
    '并行只读分析 · ' +
      complete +
      '/' +
      items.length +
      ' 份可用' +
      (complete < items.length ? ' · 结论不完整' : ''),
    ...(items.some((i) => i.skippedReview) ? ['部分交叉复核未启动，初审结论尚未独立核实。'] : []),
    ...compareFindings(
      items.flatMap((i) => (i.answer ? [{ name: reviewer(i), answer: i.answer, proof: i.proof }] : [])),
    ),
    ...[...conclusions].map(([line, names]) => names.join('、') + ' · ' + line),
    ...details,
  ].join('\n\n')
}
