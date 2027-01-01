import { tr } from './i18n.ts'
import { nativeLabels, NativeTimeouts } from './NativeTimeouts.tsx'
import { useState } from 'react'
import { ChevronRight, RotateCcw } from 'lucide-react'
import { assistantLimits } from '../shared.ts'
import {
  conflictingBash,
  timeoutBounds,
  type NativeKey,
  timeoutDefaults,
  timeoutKeys,
  validTimeouts,
  type TimeoutKey,
  type TimeoutSettings,
} from '../timeouts.ts'
import { useUI } from './ui.tsx'
import './timeouts.css'

const groups = [
  ['任务与审批', 'approvalMinutes', 'dispatchMinutes', 'codingIdleMinutes'],
  ['终端设置', 'terminalIdleMinutes', 'terminalMaxMinutes', 'disconnectSeconds', 'readGrantMinutes'],
  ['其他时限', 'warmMinutes', 'scheduleGraceMinutes', 'teamIdleMinutes', 'workerMaxMinutes'],
  ['原生 CLI'],
] as const
const fields: Record<Exclude<TimeoutKey, NativeKey>, [string, string]> = {
  approvalMinutes: ['工具审批', '超时自动拒绝。等待审批期间暂停任务的无进展计时。'],
  dispatchMinutes: ['私聊启动确认', '到期后不启动。更换 Agent 或项目忙碌都不会延期。'],
  codingIdleMinutes: [
    '编程与评审无进展',
    '达到时限的三分之二时提醒。等待审批、回答或原生任务执行期间暂停计时。工具结束后重新计时，单轮不限总时长。',
  ],
  terminalIdleMinutes: ['终端无输入', '避免无人使用的终端独占项目。输出和心跳不算输入。'],
  terminalMaxMinutes: ['终端最长使用时间', '限制单次写入授权的持续时间。填 0 取消总时限。'],
  disconnectSeconds: ['终端失联', '浏览器每 30 秒发送心跳。失联后回收终端，关闭面板仍会立即退出。'],
  readGrantMinutes: ['只读终端授权', '控制只读命令的访问时间。切换面板或关闭时提前撤销。'],
  warmMinutes: [
    '空闲进程保留',
    '适用于编程会话和个人助手。私聊仅续接可见历史一致的会话，群聊仅预热空白进程。填 0 关闭，不影响执行中的任务。',
  ],
  scheduleGraceMinutes: [
    '定时任务补执行窗口',
    '错过计划时间后，超出窗口就跳过本次。延长窗口可能让迟到的任务执行。',
  ],
  teamIdleMinutes: [
    '团队与兼容模型无进展',
    '适用于团队咨询、定时执行和兼容模型请求。个人助手使用各自的设置。',
  ],
  workerMaxMinutes: ['独立执行端无进展', '适用于独立执行端的开发任务。咨询任务使用团队无进展时限。'],
}
const same = (a: TimeoutSettings, b: TimeoutSettings) => timeoutKeys.every((k) => a[k] === b[k])

export function TimeoutPanel({ saved }: { saved: TimeoutSettings }) {
  const { act, data, open } = useUI()
  const [tab, show] = useState(0)
  const [base, setBase] = useState(saved)
  const [draft, edit] = useState(saved)
  const [busy, setBusy] = useState(false)
  const [message, say] = useState('')
  const [, ...keys] = groups[tab]
  const changed = !same(base, draft)
  const stale = !same(base, saved) && !busy
  const conflict = conflictingBash(draft)
  const invalid = conflict
    ? 'claudeBashMaxMinutes'
    : timeoutKeys.find((k) => {
        const [min, max] = timeoutBounds[k]
        return !Number.isInteger(draft[k]) || draft[k] < min || draft[k] > max
      })
  const bots = data.bots.filter((b) => b.backend === 'personal')
  function change(next: TimeoutSettings) {
    edit(next)
    say('')
  }
  async function save() {
    if (stale || !changed || busy || !validTimeouts(draft)) return
    setBusy(true)
    try {
      if ((await act('timeouts', { previous: base, next: draft }))?.ok) {
        setBase(draft)
        say(tr('已保存到工作台'))
      } else say(tr('未保存，请核对设置后重试'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="timeouts" aria-label={tr('超时设置')}>
      <header>
        <h3>{tr('超时设置')}</h3>
        <button className="link" disabled={busy} onClick={() => change(timeoutDefaults)}>
          <RotateCcw size={14} />
          {tr('恢复全部默认值')}
        </button>
      </header>
      <small>{tr('仅所有者可改。已开始的轮次、审批和终端沿用原设置。')}</small>
      <div className="timeout-tabs" role="group" aria-label={tr('超时类别')}>
        {groups.map(([name], i) => (
          <button key={name} aria-pressed={i === tab} onClick={() => show(i)}>
            {tr(name)}
          </button>
        ))}
      </div>
      <div className="timeout-scroll" key={tab}>
        {keys.map((k) => {
          const [min, max] = timeoutBounds[k]
          const [name, note] = fields[k]
          const unit = k.endsWith('Seconds') ? tr('秒') : tr('分钟')
          return (
            <div className="timeout-row" key={k}>
              <label htmlFor={k}>{tr(name)}</label>
              <span>
                <input
                  type="number"
                  id={k}
                  value={Number.isNaN(draft[k]) ? '' : draft[k]}
                  required
                  min={min}
                  max={max}
                  step={1}
                  inputMode="numeric"
                  disabled={busy}
                  aria-invalid={invalid === k}
                  aria-describedby={k + '-help'}
                  onChange={(e) => change({ ...draft, [k]: e.currentTarget.valueAsNumber })}
                />
                {unit}
              </span>
              <small id={k + '-help'}>
                {tr(note)} {tr('范围 {0}–{1} {2}。', min, max, unit)}
              </small>
            </div>
          )
        })}
        {tab === 3 && <NativeTimeouts draft={draft} change={change} busy={busy} invalid={invalid} />}
        {tab === 1 && (
          <small>
            {tr('交互终端达到前三项中的任一时限就会关闭，正在运行的命令可能中断。只读授权单独计时。')}
          </small>
        )}
        {tab === 2 &&
          bots.map((bot) => {
            const { idleMinutes, bashSeconds } = assistantLimits(bot)
            return (
              <button
                className="timeout-bot"
                key={bot.id}
                disabled={changed || busy}
                onClick={() => open({ type: 'bot', bot, capabilities: true })}
              >
                <span>
                  {bot.name} {tr('· 能力与权限')}
                  <small>
                    {tr('咨询无进展')} {idleMinutes} {tr('分钟 · Bash')} {bashSeconds} {tr('秒')}
                  </small>
                </span>
                <ChevronRight size={16} />
              </button>
            )
          })}
      </div>
      <footer>
        <small role="status" className={invalid || stale ? 'timeout-invalid' : ''}>
          {stale
            ? tr('其他窗口已更新设置')
            : conflict
              ? tr('前台命令最长时限不能短于默认时限')
              : invalid
                ? invalid in nativeLabels
                  ? tr('请留空或填写 1–1440 的整数')
                  : tr(fields[invalid as keyof typeof fields][0]) +
                    tr('需填 ') +
                    timeoutBounds[invalid].join('–') +
                    tr(' 的整数')
                : changed
                  ? tr('有未保存的更改')
                  : message}
        </small>
        {stale ? (
          <button
            className="btn"
            onClick={() => {
              setBase(saved)
              change(saved)
            }}
          >
            {tr('加载最新设置')}
          </button>
        ) : (
          <button className="btn primary" disabled={!changed || !!invalid || busy} onClick={save}>
            {busy ? tr('保存中…') : tr('保存设置')}
          </button>
        )}
      </footer>
    </section>
  )
}
