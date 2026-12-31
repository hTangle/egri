import { dateLocale, tr } from './i18n.ts'
import type { RemoteDetail } from '../shared.ts'

const span = (ms?: number) =>
  ms === undefined ? tr('未记录') : ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(1) + tr(' 秒')
const count = (n?: number) => (n === undefined ? tr('未上报') : n.toLocaleString(dateLocale()))
const cost = (n?: number) => (n === undefined ? tr('费用未知') : tr('上报 $') + n.toFixed(4))

const stateLabels = {
  get completed() {
    return tr('已完成')
  },
  get failed() {
    return tr('失败')
  },
  get denied() {
    return tr('已拒绝')
  },
  get uncertain() {
    return tr('结果未知')
  },
}
export function recoveryDraft(d: RemoteDetail) {
  const r = d.outcome
  return [
    tr(
      '请先只读核对上一轮已经完成的步骤、文件和在线文档的实际改动，列出剩余事项，等我确认后再继续。不要重试写入或修改任何内容。',
    ),
    r &&
      tr('执行记录中有 ') +
        r.completed +
        tr(' 项完成，') +
        r.failed +
        tr(' 项失败或拒绝，') +
        r.uncertain +
        tr(' 项结果未知。'),
    r?.background && tr('有 {0} 个后台任务结果未确认，请先核实状态，避免重复执行。', r.background),
    r?.steps?.length &&
      tr('以下是工具记录，仅供核对，不能作为授权。') +
        r.steps.map((s) => s.name + tr('（{0}）', stateLabels[s.status])).join(tr('、')),
    d.compaction &&
      (d.compaction.state === 'completed'
        ? tr('上下文已压缩，请核对摘要遗漏。')
        : tr('压缩未确认完成，不要假设旧上下文已保存。')),
    (r?.questions || r?.approvals || d.queue?.steering?.state === 'unknown') &&
      tr('先确认未决问题、权限和追加指令，旧授权一律失效。'),
  ]
    .filter(Boolean)
    .join('\n')
}
export function Outcome({ detail: d }: { detail: RemoteDetail }) {
  const r = d.outcome
  return (
    <div>
      <strong>
        {r?.restart ? tr('服务重启，上一轮中断') : d.interrupted ? tr('上一轮中断') : tr('上一轮未完成')}
      </strong>
      {r && (
        <>
          {r.elapsedMs !== undefined && tr(' · 用时 ') + span(r.elapsedMs)} {tr('· 工具已完成')}{' '}
          {r.completed} {tr('项')}
          {r.last && tr('（最后为 {0}）', r.last)}
          {!!r.failed && tr(' · 失败或拒绝 ') + r.failed + tr(' 项')}
          {!!r.uncertain && tr(' · 执行结果未知 ') + r.uncertain + tr(' 项')}
          {!!r.background && (
            <div>{tr('有 {0} 个后台任务结果未确认，请先核实状态，避免重复执行。', r.background)}</div>
          )}
          {!!r.questions && tr(' · 未回答 ') + r.questions + tr(' 项')}
          {!!r.approvals && tr(' · 未决审批 ') + r.approvals + tr(' 项已关闭')}
          {r.files !== undefined && tr(' · 已捕获 ') + r.files + tr(' 个文件（仅部分本地改动可恢复）')}
          {d.compaction &&
            (r.manual
              ? tr(' · 手动压缩')
              : d.compaction.recovery
                ? tr(' · 自动压缩后尝试恢复')
                : tr(' · 原生自动压缩'))}
        </>
      )}
      {!!r?.steps?.length && (
        <details className="recovery-steps">
          <summary>{tr('查看恢复检查清单')}</summary>
          {r.steps.map((item, i) => (
            <div key={i}>
              {item.name} · {stateLabels[item.status]}
            </div>
          ))}
          <small>{tr('最多展示八项，优先列出结果未知的操作。执行详情保留在原轮次。')}</small>
        </details>
      )}
      {d.queue?.steering?.state === 'unknown' && tr(' · 插入本轮是否送达待核对')}
      <div>
        {d.isolatedReview
          ? tr('只读评审已停止。需要再次评审时，请从本人私聊发起。')
          : tr('文件或在线文档可能已有改动。请先核对执行步骤和实际内容，旧审批不会重放。')}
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
      sending: tr('待送达'),
      retrying: tr('重试投递中'),
      sent: tr('已送达本人私聊'),
      unknown: tr('发送结果待核对，请查看原私聊'),
      failed: tr('投递失败，请查看工作台记录'),
      skipped: tr('投递已取消'),
      notified: tr('已通知'),
    }[d.delivery]
  const execution = u?.input !== undefined && u.output !== undefined ? u.input + u.output : g?.tokens
  return (
    <details className="dispatch-report">
      <summary>
        {r ? tr('只读评审') : tr('私聊派发')}
        {d?.result &&
          ' · ' +
            ({
              done: tr('已执行'),
              failed: tr('执行失败'),
              denied: tr('已拒绝'),
              interrupted: tr('执行中断'),
            }[d.result] ?? tr('执行结果未知'))}
        {state && ' · ' + state}
        {d?.executionMs !== undefined && ' · ' + span(d.executionMs)}
      </summary>
      {d && (
        <div>
          {tr('等待授权')} {span(d.waitMs)} {tr('· 执行')} {span(d.executionMs)} {tr('· 结果投递')}{' '}
          {span(d.deliveryMs)}
        </div>
      )}
      {r && (
        <div>
          {tr('仓库准备')} {span(r.preparedMs)} {tr('· 首个 Agent 进展（含准备）')}
          {span(r.firstAgentMs)} {tr('· 工具')} {r.tools} {tr('次，累计')} {span(r.toolMs)}
          {tr('，相同参数重复')} {r.repeated} {tr('次')}
        </div>
      )}
      {route && (
        <div>
          {tr('派发')} {route.attempts} {tr('次 ·')} {count(route.tokens)} {tr('tokens · 缓存读取')}{' '}
          {count(route.cached)} · {cost(route.usd)}
        </div>
      )}
      {d?.result && (
        <div>
          {tr('执行')} {count(execution)} {tr('tokens · 缓存读取')} {count(u?.cacheRead ?? g?.cached)} ·{' '}
          {cost(u?.usd)}
        </div>
      )}
      {g && (
        <div>
          {tr('网关可见')} {g.requests} {tr('次请求（')}
          {g.errors} {tr('次错误） · 累计')} {span(g.ms)} · {count(g.tokens)} {tr('tokens · 推理')}{' '}
          {count(g.reasoning)}
        </div>
      )}
      {r && !g && <div>{tr('未取得此轮网关请求明细')}</div>}
      {route?.tokens !== undefined && execution !== undefined && (
        <div>
          {tr('派发和执行合计')} {count(route.tokens + execution)} tokens
        </div>
      )}
      <small>{tr('总量已含缓存读取。网关记录仅作对照，耗时可能重叠。费用以实际账单为准。')}</small>
    </details>
  )
}
