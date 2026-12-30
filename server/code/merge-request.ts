import { reviewPlugin } from '../integration-plugins.ts'
import { z } from 'zod'
import { credential, shareableText } from '../runtime/steps.ts'

export type MergeRequest = { repo: string; number: number }
export type ReadDiff = (mr: MergeRequest, signal: AbortSignal, summaryOnly?: boolean) => Promise<unknown>
export const maxReviews = 4
const repository = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,99}(?:\/[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,99}){1,7}$/

// Only literal first-party links in this message grant a read. Never follow
// redirects or use a selector from model output.
export function reviewLinks(text: string, limit = maxReviews) {
  if (!reviewPlugin) return []
  const found = new Map<string, MergeRequest>()
  for (const match of text.matchAll(
    /(?:^|[\s(<（，：、。])https:\/\/([a-z0-9.-]{1,253})\/([a-zA-Z0-9_./-]{1,420})\/merge_requests\/([1-9]\d{0,9})(?:\/(?:change|changes|diffs|commits))?\/?(?=$|[\s?#)>，。；、）])/g,
  )) {
    const [, host, repo, n] = match
    if (host !== reviewPlugin.host) continue
    if (!repository.test(repo)) continue
    found.set(repo + '!' + n, { repo, number: Number(n) })
    if (found.size > limit) break
  }
  return [...found.values()]
}

export function reviewUrl(mr: MergeRequest) {
  if (!reviewPlugin || !repository.test(mr.repo) || !Number.isSafeInteger(mr.number) || mr.number < 1)
    throw Error('无效 MR 或未配置评审插件')
  return 'https://' + reviewPlugin.host + '/' + mr.repo + '/merge_requests/' + mr.number
}

export const readDiff: ReadDiff = async (mr, signal, summaryOnly = false) => {
  if (!reviewPlugin) throw Error('未配置评审插件')
  reviewUrl(mr)
  signal.throwIfAborted()
  try {
    return await reviewPlugin.readDiff({ repo: mr.repo, number: mr.number }, signal, summaryOnly)
  } catch {
    signal.throwIfAborted()
    throw Error('无法读取 MR')
  }
}

const sha = z.string().regex(/^[a-f0-9]{40,64}$/i)
const commit = z.string().regex(/^[a-f0-9]{40}$/)
export type ReviewPin = MergeRequest & { version: number; base: string; head: string; title?: string }
export function reviewPin(mr: MergeRequest, data: unknown): ReviewPin {
  const value = z
    .object({
      repository: z.object({ path: z.string() }),
      merge_request: z.object({ Number: z.number().int(), Title: z.unknown().optional() }),
      version: z.object({
        Number: z.number().int().positive(),
        SourceCommitId: commit,
        BaseCommitId: commit,
      }),
      range: z.object({ from: commit, to: commit }),
    })
    .parse(data)
  if (
    !repository.test(mr.repo) ||
    mr.repo !== value.repository.path ||
    mr.number !== value.merge_request.Number ||
    value.version.SourceCommitId !== value.range.to ||
    value.version.BaseCommitId !== value.range.from
  )
    throw Error('MR 版本不匹配')
  const pin = { ...mr, version: value.version.Number, base: value.range.from, head: value.range.to }
  const title = value.merge_request.Title
  return typeof title === 'string' &&
    title.trim() &&
    title.length <= 300 &&
    !/[\p{Cc}\p{Cf}]/u.test(title) &&
    shareableText('MR', title)
    ? { ...pin, title: title.trim() }
    : pin
}
export function pinLabel(p: ReviewPin) {
  return (
    p.repo + '!' + p.number + ' · v' + p.version + ' · ' + p.base.slice(0, 12) + '…' + p.head.slice(0, 12)
  )
}
const diff = z.object({
  repository: z.object({ path: z.string() }),
  merge_request: z.object({ Number: z.number().int(), ChangesCount: z.number().int().optional() }),
  version: z.object({ Number: z.number().int().positive(), SourceCommitId: sha }),
  range: z.object({ to: sha }),
  files: z.array(
    z.object({
      Path: z.string().min(1).max(1500),
      FromPath: z.string().nullish(),
      RawPatch: z.string().nullish(),
      Truncated: z.boolean().nullish(),
      TooLarge: z.boolean().nullish(),
      IsBinary: z.boolean().nullish(),
    }),
  ),
})
const privateFile =
  /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.ssh|id_rsa|id_ed25519|credentials\.json|auth\.json|[^/]+\.(?:pem|p12|pfx|key))(?:\/|$)/i
export function reviewMaterial(mr: MergeRequest, data: unknown, budget: number) {
  const value = diff.parse(data)
  const { merge_request: meta, version, files } = value
  if (
    value.repository.path !== mr.repo ||
    meta.Number !== mr.number ||
    version.SourceCommitId !== value.range.to
  )
    throw Error('MR 版本不匹配')
  const patches: { file: string; diff: string }[] = []
  let filtered = 0
  for (const f of files) {
    const path = f.Path
    if (
      f.IsBinary ||
      f.TooLarge ||
      f.Truncated ||
      !f.RawPatch ||
      /-----BEGIN [\w ]*PRIVATE KEY-----/.test(f.RawPatch) ||
      privateFile.test(path) ||
      privateFile.test(f.FromPath ?? '') ||
      credential.test(path) ||
      /[\r\n]/.test(path)
    )
      continue
    const cost = Buffer.byteLength(path) + Buffer.byteLength(f.RawPatch)
    if (cost > budget) continue
    const lines = f.RawPatch.split('\n').map((line) => {
      if (!credential.test(line)) return line
      filtered++
      return line[0] + '[敏感行已隐藏]'
    })
    budget -= cost
    patches.push({ file: path, diff: lines.join('\n') })
  }
  return {
    mr: mr.repo + '!' + mr.number,
    head: version.SourceCommitId.slice(0, 10),
    version: version.Number,
    total: Math.max(meta.ChangesCount ?? 0, files.length),
    filtered,
    patches,
  }
}
