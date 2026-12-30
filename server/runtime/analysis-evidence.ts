import { readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { hash } from '../store.ts'
import { readableName } from './review-files.ts'

export type EvidenceCheck = {
  digest: string
  verified: string[]
  rejected: number
}

export const findingInstructions = [
  '首行严格采用【有风险】风险主题｜一句结论。方括号内按实际情况选择 有风险、未见风险 或 待核实。主题用简洁的风险名称，同一问题不随结论改变名称。',
  '随后每条依据单独一行，格式为 [repo-1/source/相对路径:行号] 「该行一段连续原文」。行号从 1 开始。只引用可公开的短片段，不放密钥。没有依据写待核实，不编造引用。',
  '最后说明影响和待确认项，总计 450 字以内。',
].join('')

// Read from the disposable, sanitized projection only. The answer never selects
// a host path. Match both the line and a verbatim fragment before crediting it.
export async function checkEvidence(root: string, answer: string): Promise<EvidenceCheck> {
  const verified = new Set<string>()
  let rejected = 0
  const pattern = /\[(repo-[1-9]\d?\/source\/[^\]\n]{1,320}):(\d{1,8})\][ \t]*「([^「」\n]{1,300})」/gu
  let seen = 0
  for (const match of answer.matchAll(pattern)) {
    if (++seen > 8) {
      rejected++
      break
    }
    const [, file, line, snippet] = match
    const path = join(root, file)
    try {
      if (
        !readableName(file) ||
        snippet.trim().length < 3 ||
        +line < 1 ||
        (await realpath(path)) !== path
      ) {
        rejected++
        continue
      }
      const content = await readFile(path, 'utf8')
      let start = 0
      for (let i = 1; i < Number(line) && start !== -1; i++) {
        const end = content.indexOf('\n', start)
        start = end === -1 ? -1 : end + 1
      }
      const actual =
        start === -1
          ? undefined
          : content.slice(
              start,
              content.indexOf('\n', start) === -1 ? undefined : content.indexOf('\n', start),
            )
      if (!actual?.includes(snippet.trim()) || actual.includes('疑似凭据已隐藏')) rejected++
      else verified.add(file.replace('/source/', '/') + ':' + Number(line))
    } catch {
      rejected++
    }
  }
  return { digest: hash(answer.trim()), verified: [...verified], rejected }
}

type Fact = { name: string; answer: string; proof?: EvidenceCheck }
export function compareFindings(facts: Fact[]) {
  const topics = new Map<string, { label: string; names: string[]; views: Set<string> }>()
  const byLine = new Map<string, Set<string>>()
  const evidence: string[] = []
  for (const { name, answer, proof } of facts) {
    if (!proof || proof.digest !== hash(answer.trim())) continue
    const refs = proof.verified
    const header = /^【(有风险|未见风险|待核实)】(.{1,64}?)[｜|]/u.exec(answer.trim())
    evidence.push(
      name +
        ' · ' +
        (refs.length ? '原文已核对 ' + refs.join('、') : '缺少可核对的原文') +
        (proof.rejected ? ' · ' + proof.rejected + ' 处引用不符' : ''),
    )
    if (!header) continue
    const topic = header[2].trim()
    const key = topic.toLowerCase().replace(/[\s\p{P}]/gu, '')
    if (!key) continue
    const group = topics.get(key) ?? {
      label: topic,
      names: [],
      views: new Set<string>(),
    }
    group.names.push(name)
    const verdict = refs.length && !proof.rejected ? header[1] : '待核实'
    group.views.add(verdict)
    for (const ref of refs) {
      if (!byLine.has(ref)) byLine.set(ref, new Set())
      byLine.get(ref)!.add(verdict)
    }
    topics.set(key, group)
  }
  const groups = [...topics.values()].map(({ label, names, views }) => {
    const status =
      views.has('有风险') && views.has('未见风险')
        ? '结论冲突，需复核'
        : views.has('待核实')
          ? '待核实'
          : (names.length > 1 ? '判断一致 · ' : '') + [...views][0]
    return label + ' · ' + status + '（' + names.join('、') + '）'
  })
  // Distinct topics can describe different effects of the same line.
  // Flag these for review without claiming a contradiction or merging them.
  const disputed = [...byLine.entries()]
    .filter(([, v]) => v.has('有风险') && v.has('未见风险'))
    .map(([ref]) => ref)
  if (disputed.length) groups.unshift('同一处代码判断不同，需复核 · ' + disputed.join('、'))
  return [...groups, ...evidence]
}
