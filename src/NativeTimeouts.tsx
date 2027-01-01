import { useEffect, useState } from 'react'
import { nativeDefaults, type NativeKey, type NativeLimits, type TimeoutSettings } from '../timeouts.ts'
import { tr } from './i18n.ts'
import { nativeRequest } from './remote.ts'

const agents = [
  [
    'claude',
    'Claude Code',
    ['claudeBashMinutes', 'claudeBashMaxMinutes', 'claudeStallMinutes'],
    '默认前台命令 2 分钟，上限 10 分钟。较大的值也可能延长无人值守的后台命令。子智能体默认停滞 10 分钟后结束。',
  ],
  [
    'codex',
    'Codex',
    ['codexPollMinutes', 'codexMcpMinutes'],
    '后台等待默认 5 分钟，只影响单次轮询。MCP 默认 1 分钟，仅覆盖用户配置中已启用的服务。Shell 执行时限由工具决定。',
  ],
  [
    'opencode',
    'OpenCode',
    ['opencodeMcpMinutes'],
    '适用于 OpenCode v2。MCP 默认 12 小时，单个服务的配置优先。已有内联配置时不覆盖。前台 Shell 默认 2 分钟，可由单次调用指定。',
  ],
] as const

export const nativeLabels: Record<NativeKey, string> = {
  claudeBashMinutes: '前台命令默认时限',
  claudeBashMaxMinutes: '前台命令最长时限',
  claudeStallMinutes: '子智能体无进展',
  codexPollMinutes: '后台终端单次等待',
  codexMcpMinutes: 'Codex MCP 工具执行',
  opencodeMcpMinutes: 'OpenCode MCP 工具执行',
}

function duration(ms: number) {
  if (ms === 0) return tr('关闭或 0')
  return ms % 60000 === 0 ? ms / 60000 + ' ' + tr('分钟') : ms / 1000 + ' ' + tr('秒')
}

export function NativeTimeouts({
  draft,
  change,
  busy,
  invalid,
}: {
  draft: TimeoutSettings
  change: (next: TimeoutSettings) => void
  busy: boolean
  invalid?: string
}) {
  const [values, set] = useState<NativeLimits | null>()
  useEffect(() => {
    const ctl = new AbortController()
    nativeRequest<NativeLimits>('nativeTimeouts', {}, ctl.signal).then(
      (v) => {
        if (!ctl.signal.aborted) set(v)
      },
      () => {
        if (!ctl.signal.aborted) set(null)
      },
    )
    return () => ctl.abort()
  }, [])
  return (
    <section className="native-limits">
      <header>
        <h4>{tr('原生 CLI 时限')}</h4>
        <button className="link" disabled={busy} onClick={() => change({ ...draft, ...nativeDefaults })}>
          {tr('全部沿用 CLI')}
        </button>
      </header>
      <small id="native-guidance">
        {tr(
          '仅影响本机下一轮编程任务。留空沿用 CLI，填写 1–1440 分钟。不会修改全局配置、审批、授权或连接保护。',
        )}
      </small>
      {agents.map(([agent, title, keys, note]) => {
        const limits = values?.[agent]
        const configured = Object.entries(limits ?? {}).filter(([k]) => k !== 'unreadable')
        return (
          <div key={agent}>
            <strong>{title}</strong>
            <small id={agent + '-timeout-help'}>{tr(note)}</small>
            {keys.map((k) => (
              <div className="timeout-row" key={k}>
                <label htmlFor={k}>{tr(nativeLabels[k])}</label>
                <span>
                  <input
                    type="number"
                    id={k}
                    placeholder={tr('沿用 CLI')}
                    value={draft[k] || ''}
                    min={1}
                    max={1440}
                    step={1}
                    inputMode="numeric"
                    disabled={busy}
                    aria-invalid={invalid === k}
                    aria-describedby={'native-guidance ' + agent + '-timeout-help'}
                    onChange={(e) =>
                      change({
                        ...draft,
                        [k]: e.currentTarget.value === '' ? 0 : e.currentTarget.valueAsNumber,
                      })
                    }
                  />
                  {tr('分钟')}
                </span>
              </div>
            ))}
            {configured.length > 0 && <small>{tr('本机配置值（只读）')}</small>}
            {configured.map(([key, list]) => (
              <small key={key} className="native-value">
                <code>{key}</code>
                <b>{list.map(duration).join(' / ')}</b>
              </small>
            ))}
            {(!configured.length || limits?.unreadable) && (
              <small>
                {values === undefined
                  ? tr('加载中…')
                  : !limits || limits.unreadable
                    ? tr('无法读取部分配置')
                    : tr('本机配置文件中未检测到时限')}
              </small>
            )}
          </div>
        )
      })}
    </section>
  )
}
