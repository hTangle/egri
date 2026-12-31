import { tr } from './i18n.ts'
import { useUI } from './ui.tsx'
import { timeoutDefaults, type TimeoutSettings } from '../timeouts.ts'
import { useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { errorMessage } from './remote.ts'

const endpoint = '/api/runtime/terminal'
export default function InteractiveTerminal({ id, blocked }: { id: string; blocked: boolean }) {
  const { data } = useUI()
  const [grant, setGrant] = useState<TimeoutSettings>()
  const settings = data.timeouts ?? timeoutDefaults
  const box = useRef<HTMLDivElement>(null)
  const [running, start] = useState(false)
  const [notice, say] = useState('')
  const send = useRef<(data: string) => void>(() => {})
  useEffect(() => {
    const host = box.current
    if (!running || !host) return
    const ctrl = new AbortController()
    const term = new Terminal({
      fontSize: 13,
      fontFamily: 'Menlo, Consolas, monospace',
      scrollback: 3500,
      cursorBlink: true,
      theme: { background: '#10222c', foreground: '#ebf6f9' },
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(host)
    // Keep Escape inside terminal applications instead of dismissing the dialog.
    term.attachCustomKeyEventHandler((e) => {
      if (e.key === 'Escape') e.preventDefault()
      return true
    })
    fit.fit()
    let ticket = ''
    let pending = Promise.resolve()
    function fail(e: unknown) {
      if (ctrl.signal.aborted) return
      say(errorMessage(e))
      start(false)
    }
    const input = async (event: object | 'close' | 'ping') => {
      const res = await fetch(endpoint + '/input', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, ticket, event }),
        keepalive: event === 'close',
      })
      if (!res.ok) throw Error((await res.json()).error || tr('终端已关闭'))
    }
    function enqueue(event: object | 'ping') {
      if (!ticket || ctrl.signal.aborted) return
      pending = pending.then(() => (ctrl.signal.aborted ? undefined : input(event))).catch(fail)
    }
    term.onResize((size) => enqueue(size))
    const observer = new ResizeObserver(() => {
      if (host.clientWidth) fit.fit()
    })
    observer.observe(host)
    async function connect() {
      const res = await fetch(endpoint, {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, confirm: true, cols: term.cols, rows: term.rows }),
      })
      if (!res.ok) throw Error((await res.json()).error || tr('无法启动交互终端'))
      ticket = res.headers.get('X-Egri-Terminal') || ''
      if (!res.body || !ticket) throw Error(tr('设备未提供交互终端'))
      if (ctrl.signal.aborted) return
      term.focus()
      send.current = (data) => {
        for (let i = 0; i < data.length;) {
          let end = i + 8192
          if (end < data.length && /[\uD800-\uDBFF]/.test(data[end - 1])) end--
          enqueue({ data: data.slice(i, end) })
          i = end
        }
      }
      term.onData(send.current)
      enqueue({ cols: term.cols, rows: term.rows })
      const reader = res.body.getReader()
      while (!ctrl.signal.aborted) {
        const { value, done } = await reader.read()
        if (done) break
        await new Promise<void>((resolve) => term.write(value, resolve))
      }
      if (!ctrl.signal.aborted) {
        ticket = ''
        start(false)
        say(tr('终端已结束。若没有出现提示符，请检查设备的系统沙箱和 Python 3。'))
      }
    }
    // Streaming reverse proxies can hold the upstream socket after a client disappears.
    const heartbeat = setInterval(() => enqueue('ping'), 30000)
    void connect().catch(fail)
    return () => {
      clearInterval(heartbeat)
      ctrl.abort()
      if (ticket) void input('close').catch(() => {})
      observer.disconnect()
      term.dispose()
    }
  }, [running, id])
  const limits = running && grant ? grant : settings
  return (
    <div className="interactive-term">
      <small>
        {tr('独立 Bash，可修改当前项目文件，禁用网络，不加载个人配置。打开期间项目独占。 关闭面板、连续')}{' '}
        {limits.terminalIdleMinutes} {tr('分钟无输入或')} {limits.disconnectSeconds}{' '}
        {tr('秒未收到心跳或输入会结束终端。')}
        {limits.terminalMaxMinutes
          ? tr('单次最长 ') + limits.terminalMaxMinutes + tr(' 分钟。')
          : tr('不限总时长。')}
      </small>
      {running ? (
        <>
          <div ref={box} className="term-host" aria-label={tr('项目终端')} />
          <div>
            {['Ctrl+C', 'Ctrl+D', 'Tab', '↑', '↓'].map((v, i) => (
              <button
                className="btn"
                key={v}
                onClick={() => send.current(['\x03', '\x04', '\t', '\x1b[A', '\x1b[B'][i])}
              >
                {v}
              </button>
            ))}
            <button className="btn" onClick={() => start(false)}>
              {tr('关闭终端')}
            </button>
          </div>
        </>
      ) : (
        <button
          className="btn"
          disabled={blocked}
          onClick={() => {
            say('')
            setGrant(settings)
            start(true)
          }}
        >
          {tr('授权并启动交互终端')}
        </button>
      )}
      {blocked && <small>{tr('请等任务和队列结束，并使用允许写入的开发会话。')}</small>}
      {notice && <small role="status">{notice}</small>}
    </div>
  )
}
