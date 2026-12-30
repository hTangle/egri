import { contentRefused } from './compact-watch.ts'
import type { Channel, Frame } from './protocol.ts'
import type { Compaction } from '../../shared.ts'

const policy = '上游以输入包含敏感内容为由拒绝了请求'
function permanent(row: Frame) {
  if (contentRefused(row.compact_error) || contentRefused(row.error)) return policy
  if (row.error_status === 401 || row.error === 'authentication_error') return '上游身份验证失败'
  if (row.error_status === 403 || row.error === 'permission_error') return '上游拒绝了访问权限'
  if (row.error === 'model_not_found') return '上游找不到指定的模型'
  if (row.error === 'invalid_request') return '上游明确拒绝了无效请求'
}
function transient(row: Frame) {
  if (row.error_status === 429 || row.error === 'rate_limit') return '模型限流'
  if (row.error_status === null) return '连接异常或超时'
  if (Number.isInteger(row.error_status) && Number(row.error_status) >= 500) return '模型服务暂时异常'
  return '请求暂时失败'
}

export function claudeCompaction(
  ch: Channel,
  interrupt: () => void,
  manual: boolean,
  settled: () => boolean,
) {
  let since: number | undefined
  let retries = 0
  let failedRequests = 0
  let lastFailure = ''
  let blocked = false
  let completed = false
  function report(state: Compaction['state'], reason?: string) {
    ch.compact?.({ state, retries, reason })
    if (state !== 'running') since = undefined
  }
  function reject(reason: string, recoverable = reason === policy) {
    if (blocked) return
    blocked = true
    const compact = since !== undefined
    if (compact) {
      report('failed', reason)
      if (recoverable && !manual && settled()) ch.recoverCompact?.()
    }
    // Only stop this CLI process. Its parent handles queue pausing and saves completed steps.
    interrupt()
    ch.done((compact ? '上下文压缩失败，' : '') + reason + '。已停止本轮，未自动重发。')
  }
  function retry(n: number, reason: string) {
    retries = Math.max(n, retries)
    lastFailure = reason
    report('running', reason)
  }
  return {
    get running() {
      return since !== undefined
    },
    get completed() {
      return completed
    },
    watch(id: string) {
      ch.watchCompact?.(id, (denied, at) => {
        // Native stdout and the gateway log are delivered independently.
        if (since === undefined || at < since - 1000 || blocked) return
        if (denied) {
          retries = Math.max(retries, failedRequests)
          return reject(policy)
        }
        // Gateway logs a terminal row per client attempt, in addition to route hops.
        // The first failed request was not itself a retry.
        retry(failedRequests++, '网关请求暂时失败')
      })
    },
    status(row: Frame) {
      if (blocked || (completed && row.compact_result === 'failed' && since === undefined)) return
      // Some CLI versions emit a terminal status without the opening event.
      // Only the protocol's explicit compact_result establishes this boundary.
      if (
        row.subtype === 'status' &&
        row.compact_result === 'failed' &&
        since === undefined &&
        !blocked &&
        !completed
      ) {
        since = Date.now()
        retries = failedRequests = 0
        lastFailure = ''
        completed = false
      }
      if (row.subtype === 'status' && row.status === 'compacting' && !row.compact_result) {
        if (since === undefined) {
          since = Date.now()
          completed = false
          retries = failedRequests = 0
          lastFailure = ''
          ch.phase?.('compacting')
          report('running')
        }
        return
      }
      if (row.subtype === 'api_retry') {
        const reason = permanent(row)
        if (reason) return reject(reason)
        if (since !== undefined) {
          const n =
            Number.isSafeInteger(row.attempt) && Number(row.attempt) > 0 ? Number(row.attempt) : retries + 1
          retry(n, transient(row))
        } else ch.phase?.(row.error_status === 429 || row.error === 'rate_limit' ? 'throttled' : 'retrying')
        return
      }
      if (row.subtype === 'compact_boundary' || row.compact_result === 'success') {
        if (completed || blocked) return
        completed = true
        retries = Math.max(retries, failedRequests)
        if (since !== undefined || manual) report('completed')
        ch.phase?.('waiting')
      } else if (row.subtype === 'status' && row.compact_result === 'failed') {
        const reason = permanent(row)
        if (reason) return reject(reason)
        const detail = lastFailure || 'Claude Code 未能完成压缩，未提供可识别的原因'
        if (manual || (since !== undefined && ch.recoverCompact)) return reject(detail, true)
        report('failed', detail)
        ch.phase?.('waiting')
      } else if (row.subtype === 'status' && row.status === 'requesting') ch.phase?.('waiting')
    },
    resumed() {
      if (since !== undefined) report('unknown', lastFailure || '未收到压缩结果')
    },
  }
}
