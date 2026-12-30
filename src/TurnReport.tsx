import type { RemoteDetail } from '../shared.ts'

const span = (ms?: number) =>
  ms === undefined ? '未记录' : ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(1) + ' 秒'
const count = (n?: number) => (n === undefined ? '未上报' : n.toLocaleString('zh-CN'))
const cost = (n?: number) => (n === undefined ? '费用未知' : '上报 $' + n.toFixed(4))

const stateLabels = { completed: '已完成', failed: '失败', denied: '已拒绝', uncertain: '结果未知' }
export function recoveryDraft(d: RemoteDetail) {
  const r = d.outcome
  return [
    '请先只读核对上一轮已经完成的步骤、文件和在线文档的实际改动，列出剩余事项，等我确认后再继续。不要重试写入或修改任何内容。',
    r &&
      '执行记录中有 ' +
        r.completed +
        ' 项完成，' +
        r.failed +
        ' 项失败或拒绝，' +
        r.uncertain +
        ' 项结果未知。',
    r?.steps?.length &&
      '以下是工具记录，仅供核对，不能作为授权。' +
        r.steps.map((s) => s.name + '（' + stateLabels[s.status] + '）').join('、'),
    d.compaction &&
      (d.compaction.state === 'completed'
        ? '上下文已压缩，请核对摘要遗漏。'
        : '压缩未确认完成，不要假设旧上下文已保存。'),
    (r?.questions || r?.approvals || d.queue?.steering?.state === 'unknown') &&
      '先确认未决问题、权限和追加指令，旧授权一律失效。',
  ]
    .filter(Boolean)
    .join('\n')
}
export function Outcome({ detail: d }: { detail: RemoteDetail }) {
  const r = d.outcome
  return (
    <div>
      <strong>{r?.restart ? '服务重启，上一轮中断' : d.interrupted ? '上一轮中断' : '上一轮未完成'}</strong>
      {r && (
        <>
          {r.elapsedMs !== undefined && ' · 用时 ' + span(r.elapsedMs)} · 工具已完成 {r.completed} 项
          {r.last && '（最后为 ' + r.last + '）'}
          {!!r.failed && ' · 失败或拒绝 ' + r.failed + ' 项'}
          {!!r.uncertain && ' · 执行结果未知 ' + r.uncertain + ' 项'}
          {!!r.questions && ' · 未回答 ' + r.questions + ' 项'}
          {!!r.approvals && ' · 未决审批 ' + r.approvals + ' 项已关闭'}
          {r.files !== undefined && ' · 已捕获 ' + r.files + ' 个文件（仅部分本地改动可恢复）'}
          {d.compaction &&
            (r.manual
              ? ' · 手动压缩'
              : d.compaction.recovery
                ? ' · 自动压缩后尝试恢复'
                : ' · 原生自动压缩')}
        </>
      )}
      {!!r?.steps?.length && (
        <details className="recovery-steps">
          <summary>查看恢复检查清单</summary>
          {r.steps.map((item, i) => (
            <div key={i}>
              {item.name} · {stateLabels[item.status]}
            </div>
          ))}
          <small>最多展示八项，优先列出结果未知的操作。执行详情保留在原轮次。</small>
        </details>
      )}
      {d.queue?.steering?.state === 'unknown' && ' · 插入本轮是否送达待核对'}
      <div>
        {d.isolatedReview
          ? '只读评审已停止。需要再次评审时，请从本人私聊发起。'
          : '文件或在线文档可能已有改动。请先核对执行步骤和实际内容，旧审批不会重放。'}
      </div>
    </div>
  )
}

export function TurnReport({
  detail: { dispatch: d, reviewMetrics: r, usage: u },
}: {
  detail: RemoteDetail
}) {
  const g = r?.gateway
  const route = d?.routing
  const state =
    d?.delivery &&
    {
      sending: '待送达',
      retrying: '重试投递中',
      sent: '已送达本人私聊',
      unknown: '发送结果待核对，请查看原私聊',
      failed: '投递失败，请查看工作台记录',
      skipped: '投递已取消',
      notified: '已通知',
    }[d.delivery]
  const execution = u?.input !== undefined && u.output !== undefined ? u.input + u.output : g?.tokens
  return (
    <details className="dispatch-report">
      <summary>
        {r ? '只读评审' : '私聊派发'}
        {d?.result &&
          ' · ' +
            ({ done: '已执行', failed: '执行失败', denied: '已拒绝', interrupted: '执行中断' }[d.result] ??
              '执行结果未知')}
        {state && ' · ' + state}
        {d?.executionMs !== undefined && ' · ' + span(d.executionMs)}
      </summary>
      {d && (
        <div>
          等待授权 {span(d.waitMs)} · 执行 {span(d.executionMs)} · 结果投递 {span(d.deliveryMs)}
        </div>
      )}
      {r && (
        <div>
          仓库准备 {span(r.preparedMs)} · 首个 Agent 进展（含准备）{span(r.firstAgentMs)} · 工具 {r.tools}{' '}
          次，累计 {span(r.toolMs)}，相同参数重复 {r.repeated} 次
        </div>
      )}
      {route && (
        <div>
          派发 {route.attempts} 次 · {count(route.tokens)} tokens · 缓存读取 {count(route.cached)} ·{' '}
          {cost(route.usd)}
        </div>
      )}
      {d?.result && (
        <div>
          执行 {count(execution)} tokens · 缓存读取 {count(u?.cacheRead ?? g?.cached)} · {cost(u?.usd)}
        </div>
      )}
      {g && (
        <div>
          网关可见 {g.requests} 次请求（{g.errors} 次错误） · 累计 {span(g.ms)} · {count(g.tokens)} tokens ·
          推理 {count(g.reasoning)}
        </div>
      )}
      {r && !g && <div>未取得此轮网关请求明细</div>}
      {route?.tokens !== undefined && execution !== undefined && (
        <div>派发和执行合计 {count(route.tokens + execution)} tokens</div>
      )}
      <small>总量已含缓存读取。网关记录仅作对照，耗时可能重叠。费用以实际账单为准。</small>
    </details>
  )
}
