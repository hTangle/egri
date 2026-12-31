import { tr } from './i18n.ts'
import { useLayoutEffect, useRef, useState } from 'react'
import { Blocks, ChevronDown, FileText, UsersRound } from 'lucide-react'
import type { LocalSkill } from '../team.ts'
import { Badge, Logo } from './ui.tsx'

const status = {
  get available() {
    return tr('未授权')
  },
  get granted() {
    return tr('已授权')
  },
  get changed() {
    return tr('需重新授权')
  },
  get missing() {
    return tr('已暂停')
  },
}

export function SkillCard({
  skill,
  selected,
  toggle,
  edit,
}: {
  skill: LocalSkill
  selected: boolean
  toggle: () => void
  edit: () => void
}) {
  const [expanded, expand] = useState(false)
  const [long, more] = useState(false)
  const description = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const el = description.current!
    if (expanded) return
    const measure = () => more(el.scrollHeight > el.clientHeight + 1)
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    measure()
    return () => observer.disconnect()
  }, [expanded, skill.description])
  const { name, source } = skill
  return (
    <article className={'skill-card' + (selected ? ' picked' : '')}>
      <label className="check skill-main">
        <span className="skill-name">
          <input
            type="checkbox"
            aria-label={tr('选择本机技能 ') + name}
            checked={selected}
            onChange={toggle}
          />
          <strong>{name}</strong>
          <Badge state={skill.status === 'granted' ? 'ok' : skill.status === 'available' ? 'gray' : 'warn'}>
            {status[skill.status]}
          </Badge>
        </span>
        <span ref={description} className={'skill-description' + (expanded ? ' expanded' : '')}>
          {skill.status === 'changed' && <b>{tr('文件已更新，请核对后重新授权。')} </b>}
          {skill.description ||
            (skill.status === 'missing' ? tr('未找到此技能，原授权已暂停。') : tr('暂无说明'))}
        </span>
      </label>
      <div className="skill-meta">
        <span>
          {source === 'Claude Code' || source === 'Codex' ? (
            <span aria-hidden="true">
              <Logo agent={source === 'Codex' ? 'codex' : 'claude'} size={15} />
            </span>
          ) : (
            <Blocks size={14} />
          )}
          {source || tr('来源不可用')}
        </span>
        {!!skill.references && (
          <span>
            <FileText size={13} />
            {skill.references} {tr('页参考')}
          </span>
        )}
        {skill.status === 'granted' && (
          <button className="link" aria-label={tr('设置排除群 ') + name} onClick={edit}>
            <UsersRound size={13} />
            {tr('排除群（')}
            {skill.excluded.length}）
          </button>
        )}
        {long && (
          <button
            className="link skill-more"
            aria-expanded={expanded}
            aria-label={(expanded ? tr('收起') : tr('展开')) + tr('说明 ') + name}
            onClick={() => expand(!expanded)}
          >
            {expanded ? tr('收起') : tr('展开')}
            <ChevronDown size={14} />
          </button>
        )}
      </div>
    </article>
  )
}
