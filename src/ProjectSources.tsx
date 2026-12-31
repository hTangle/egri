import { tr } from './i18n.ts'
import { useEffect, useState } from 'react'
import { BookOpen, ChevronDown, FileCode2 } from 'lucide-react'
import type { Message, Session } from '../shared.ts'
import { useUI } from './ui.tsx'
import { projectName } from './sessions.ts'
import { errorMessage } from './remote.ts'
import './sources.css'

export async function requestCode<T>(payload: object, signal?: AbortSignal): Promise<T> {
  const res = await fetch('/api/code', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  })
  const data = await res.json()
  if (!res.ok)
    throw Error(typeof data.error === 'string' && data.error ? tr(data.error) : tr('项目资料请求失败'))
  return data
}

export function ProjectButton({ session: s }: { session: Session }) {
  const { data, open } = useUI()
  if (!data.runtime || data.bots.find((b) => b.id === s.bot)?.backend !== 'personal' || s.links.length)
    return null
  return (
    <button
      type="button"
      className={'code-access' + (s.code ? ' enabled' : '')}
      onClick={() => open({ type: 'sources', id: s.id })}
    >
      <BookOpen size={15} />
      <strong>{s.code ? tr('项目资料') : tr('关联项目代码')}</strong>
      {s.code ? (
        <>
          <span>
            {projectName(s.code.directory)} · {s.code.paths.length} {tr('个文件')}
          </span>
          <code>{s.code.commit.slice(0, 8)}</code>
        </>
      ) : (
        <span>{s.codeVersion ? tr('已撤销 · 仅工作台') : tr('仅限所选文件')}</span>
      )}
      <ChevronDown size={14} />
    </button>
  )
}

export function Evidence({ message: m, session: s }: { message: Message; session: Session }) {
  const [index, select] = useState<number>()
  const [text, setText] = useState('')
  const [error, fail] = useState('')
  const enabled = !!s.code && s.codeVersion === m.codeVersion
  useEffect(() => {
    if (index === undefined || !enabled) return
    const ctrl = new AbortController()
    void requestCode<{ text: string }>({ id: s.id, action: 'excerpt', message: m.id, index }, ctrl.signal)
      .then((r) => {
        if (!ctrl.signal.aborted) setText(r.text)
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) fail(errorMessage(e))
      })
    return () => ctrl.abort()
  }, [index, m.id, s.id, enabled])
  if (!m.evidence) return null
  const active = index === undefined ? undefined : m.evidence.ranges[index]
  return (
    <section className="code-evidence">
      <small>
        {tr('本轮参考 ·')} {m.evidence.commit.slice(0, 8)}
        {!enabled && tr(' · 授权已变更')}
      </small>
      {m.evidence.ranges.map((r, i) => (
        <button
          key={i}
          disabled={!enabled}
          aria-expanded={enabled && index === i}
          onClick={() => {
            setText('')
            fail('')
            select(index === i ? undefined : i)
          }}
        >
          <FileCode2 size={14} />
          <span>{r.path}</span>
          <code>
            L{r.start}–{r.end}
          </code>
        </button>
      ))}
      {enabled &&
        active &&
        (text ? (
          <pre>
            {text.split('\n').map((line, i) => (
              <div key={i}>
                <span>{active.start + i}</span>
                {line + '\n'}
              </div>
            ))}
          </pre>
        ) : (
          <small>{error || tr('正在读取已授权版本…')}</small>
        ))}
    </section>
  )
}
