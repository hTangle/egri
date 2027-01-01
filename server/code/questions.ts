import type { SharedRepository } from '../../shared.ts'
import { discussionCandidate, similarity, type Match } from '../assistant-retrieval.ts'
import { embed } from '../memory-encoder.ts'
import { releaseRequest } from './snapshot-versions.ts'
import { terms } from './search.ts'

export const codeCommand = /^!(?:代码|code)(?:\s|$)/i
export const listQuestion =
  /(?:哪些|什么|几个|多少)(?:可用的?|有权限的?|可查的?|能查的?|共享的?)?(?:仓库|代码库)(?:呢|呀|吗|[?？。\s]|$)|(?:列出|查看|显示)(?:所有|可用|已授权|共享|可查|我能查|我有权限|当前|的)*(?:仓库|代码库)[?？。\s]*$|(?:仓库|代码库)(?:列表|清单|有哪些)|\b(?:list|which|what) (?:available )?repos(?:itories)?\b/i
const codeWords =
  /代码|源码|代码库|仓库|函数|接口|前端|后端|服务端|调用链|调用方|调用栈|实现逻辑|在哪.{0,3}实现|[怎如].{1,4}实现|报错|异常栈|错误码|路由|服务调用|请求参数|调用关系|数据流|中间件|数据库|\b(?:source code|repository|repo|implementation|function|method|class|endpoint|api|stack trace)\b/i
const identifier =
  /[a-z][A-Z][a-z]|\b\w+_\w+\b|\b\w+\(\)|\b[\w.-]+\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|sql|vue|md)\b|\/\w+\/[\w.-]+/
const ask =
  /[?？]|查|找|分析|解释|梳理|定位|看看|看下|看一看|对比|为何|为什么|什么|哪里|哪儿|怎么|如何|是否|支持|限制|逻辑|返回|实现|调用|定义|流程|讲讲|介绍|说明|哪些|为啥|咋|吗|\b(?:how|why|what|where|explain|find|review|trace|show)\b/i
const unrelated =
  /^(?:请你?|麻烦你?|帮我|帮忙|直接)?(?:帮我|帮忙|直接)?(?:记住|忘掉|忘记|总结群|总结最近|翻译|修改|删除|写入|提交|合并|部署|执行|推送|发布|重启)|^(?:请)?(?:不要|别)(?:去)?(?:查|看|读)/

type Choice = Pick<SharedRepository, 'name' | 'description'>

export function mayNameRepository(text: string) {
  return !unrelated.test(text) && ask.test(text)
}

// This only extends the router for short continuations of an existing search.
// The assistant decides what the user is asking and whether to seek clarification.
export function continuation(text: string, match?: Match) {
  return (
    !text.startsWith('!') &&
    !unrelated.test(text) &&
    !discussionCandidate(text, match?.scores) &&
    /^(?:那|所以|接着|继续|然后|再查|再看|具体呢|为什么[？?]?$|为啥[？?]?$|怎么改|怎么修|如何解决|有没有别的|上面|刚才|这个呢|它呢|what about\b|and what\b|why[?]?$|continue\b)/i.test(
      text,
    )
  )
}

export function named(text: string, repo: Choice) {
  const name = repo.name.toLowerCase()
  const lower = text.toLowerCase()
  for (let i = lower.indexOf(name); i !== -1; i = lower.indexOf(name, i + 1)) {
    if (!/[a-z0-9_-]/.test(lower[i - 1] ?? '') && !/[a-z0-9_-]/.test(lower[i + name.length] ?? ''))
      return true
  }
  return false
}

function overlap(words: string[], repo: Choice) {
  const description = (repo.description ?? '').toLowerCase()
  return words.filter((t) => description.includes(t)).length
}

// Keep normal conversation, write approvals and personal memory out of the
// search pipeline. Both this gate and selection see the caller's ACL slice only.
export function isQuestion(text: string, repos: Choice[], match?: Match) {
  if (text.startsWith('!') || unrelated.test(text)) return false
  if (listQuestion.test(text) || releaseRequest(text)) return true
  if (discussionCandidate(text, match?.scores)) return false
  const words = terms(text)
  if (match && repos.length) {
    const { code, other, discussion } = match.scores
    const anchored = identifier.test(text) || repos.some((r) => named(text, r) || overlap(words, r) > 0)
    if (other > code + 0.12 && !identifier.test(text)) return false
    if (anchored && (identifier.test(text) || code >= 0.52 || ask.test(text))) return true
    if (code >= 0.64 && code > Math.max(discussion, other) + 0.06) return true
  }
  if (!ask.test(text)) return false
  const diagnosis =
    /不支持|失败|不能|不了|不生效|没生效|被拒绝|上限|超时|限制|校验|报错|异常|流程|逻辑|实现/.test(text) &&
    vocabulary.some((pair) => text.includes(pair.split(' ')[0]))
  return (
    diagnosis ||
    codeWords.test(text) ||
    identifier.test(text) ||
    repos.some((r) => named(text, r) || overlap(words, r) > 0)
  )
}

const limit = 4
export function specifiesRepository(query: string) {
  return /(?:\b(?:repo|repository)\s+|(?:代码库|仓库)(?:名为|名是|为|：|:)\s*)[\w.-]+|[\w.-]+\s*(?:这个|的)?(?:仓库|代码库)/i.test(
    query,
  )
}
export async function candidates<T extends Choice>(
  query: string,
  repos: T[],
  signal: AbortSignal,
  match?: Match,
) {
  const explicit = repos.filter((r) => named(query, r))
  if (explicit.length) return explicit.length <= limit ? explicit : []
  // Never reinterpret an explicit, unknown repository as an invitation to
  // search elsewhere. Do not look up hidden aliases even to disambiguate.
  if (specifiesRepository(query)) return []
  if (repos.length <= 1) return repos
  const words = terms(query)
  const tokens = new Set(terms(searchQuery(query)).filter((w) => w.length >= 3))
  const ranked = repos.map((repo) => {
    const matches = terms(repo.name).filter((t) => tokens.has(t))
    return { repo, score: overlap(words, repo) + matches.length }
  })
  const exact = ranked.filter((r) => r.score > 0).sort((a, b) => b.score - a.score)
  if (exact.length && exact.length <= limit) return exact.map((r) => r.repo)
  // Reuse Egri's local encoder, without a remote planner call or access to
  // the private memory index. Low-confidence matches need source evidence.
  if (repos.some((r) => r.description) || repos.length > limit) {
    try {
      const q = match?.vector ?? (await embed([query.slice(0, 500)]))[0]
      for (let i = 0; i < ranked.length; i += 16) {
        signal.throwIfAborted()
        const batch = ranked.slice(i, i + 16)
        const vectors = await embed(batch.map(({ repo }) => repo.name + ' ' + (repo.description ?? '')))
        batch.forEach((r, j) => {
          r.score += similarity(vectors[j], q)
        })
      }
      ranked.sort((a, b) => b.score - a.score)
      if (ranked[0].score >= 0.65)
        return ranked
          .filter((r) => r.score >= ranked[0].score - 0.07)
          .slice(0, limit)
          .map((r) => r.repo)
    } catch {
      signal.throwIfAborted()
    }
  }
  return repos.length <= limit ? repos : []
}

// Local, transparent query expansion for common Chinese questions about
// English identifiers. An owner can add project-specific pairs in the UI.
const vocabulary = [
  '发票 invoice',
  '开票 invoice',
  '账单 billing',
  '订单 order',
  '支付 payment',
  '登录 login',
  '认证 auth',
  '权限 permission',
  '图片 image',
  '图像 image',
  '视频 video',
  '生成 generate',
  '模型 model',
  '删除 delete remove',
  '新建 create',
  '创建 create',
  '更新 update',
  '发布 publish',
  '恢复 restore',
  '保存 save',
  '上传 upload',
  '下载 download',
  '消息 message',
  '会话 session',
  '缓存 cache',
  '超时 timeout',
  '重试 retry',
  '限流 rateLimit',
  '用户 user',
  '搜索 search',
  '审批 approval',
  '退款 refund',
  '库存 inventory',
  '通知 notification',
]

export function searchQuery(text: string, repo?: SharedRepository) {
  const pairs = [...vocabulary, ...(repo?.description ?? '').split(/[，,、;；\n]/)]
  const hints = pairs
    .filter((pair) => pair.match(/[\p{Script=Han}]{2,}/gu)?.some((t) => text.includes(t)))
    .flatMap((pair) => pair.match(/[a-zA-Z]\w+/g) ?? [])
  return [text, ...hints].join(' ')
}
