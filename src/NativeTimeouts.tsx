import { useEffect, useState } from 'react'
import type { NativeLimits } from '../timeouts.ts'
import { tr } from './i18n.ts'
import { nativeRequest } from './remote.ts'

const agents = [
  [
    'claude',
    'Claude Code',
    '前台命令默认 2 分钟。流式非交互模式下，后台命令默认 30 分钟，最长 2 小时。网关流空闲约 5 分钟。MCP 网络与本地空闲分别为 5 和 30 分钟。',
  ],
  ['codex', 'Codex', '一次性命令默认 10 秒。交互命令可继续运行。模型流空闲 5 分钟，MCP 工具默认 60 秒。'],
  [
    'opencode',
    'OpenCode',
    '前台命令默认 2 分钟，支持时转入后台。HTTP 响应头等待 5–10 分钟，流间隔 15 分钟，MCP 工具默认 12 小时。',
  ],
] as const
function duration(ms: number) {
  if (ms === 0) return tr('关闭或 0')
  return ms % 60000 === 0 ? ms / 60000 + ' ' + tr('分钟') : ms / 1000 + ' ' + tr('秒')
}

export function NativeTimeouts() {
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
      <h4>{tr('原生 CLI 时限')}</h4>
      <small>
        {tr(
          '以下为常见默认值和本机用户配置中识别到的时限。项目、版本、服务商和单次命令可覆盖默认值。此处只读。',
        )}
      </small>
      {agents.map(([agent, title, note]) => {
        const limits = values?.[agent]
        const configured = Object.entries(limits ?? {}).filter(([k]) => k !== 'unreadable')
        return (
          <div key={agent}>
            <strong>{title}</strong>
            <small>{tr(note)}</small>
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
                    : tr('未检测到时限覆盖')}
              </small>
            )}
          </div>
        )
      })}
    </section>
  )
}
