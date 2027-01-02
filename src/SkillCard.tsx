import { tr } from './i18n.ts'
import { useLayoutEffect, useRef, useState } from 'react'
import { ShieldCheck, Blocks, ChevronDown, FileText, UsersRound } from 'lucide-react'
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
            {tr('排除群（{0}）', skill.excluded.length)}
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

export function EnvironmentSkillCard({
  skill,
  environment,
  shared,
  edit,
}: {
  skill: LocalSkill
  environment: NonNullable<LocalSkill['environment']>
  shared: boolean
  edit: () => void
}) {
  const active = skill.status === 'granted' && shared
  const label = environment.label.charAt(0).toUpperCase() + environment.label.slice(1)
  const state = !environment.verified
    ? tr('需核验安装')
    : skill.status === 'changed'
      ? tr('待确认只读授权')
      : skill.status !== 'granted'
        ? tr('群聊未授权')
        : shared
          ? tr('群聊只读')
          : tr('群共享已关闭')
  return (
    <article className="skill-card environment-card">
      <div className="skill-name">
        <ShieldCheck size={18} />
        <strong>{tr('{0} 环境查询', label)}</strong>
        <Badge state={active ? 'ok' : !environment.verified || environment.saved ? 'warn' : 'gray'}>
          {state}
        </Badge>
      </div>
      <p className="skill-description expanded">
        {tr(
          '首次 @ 助手时指定一个环境 ID。启用群上下文和记忆后，查询成功即可在同一话题继续 @ 追问。支持只读诊断和健康检查，不允许任意命令、写入或读取凭据。',
        )}
      </p>
      {!environment.verified ? (
        <small>{tr('请核对环境插件、技能安装及脚本指纹。校验通过后才能授权。')}</small>
      ) : (
        skill.status === 'changed' && <small>{tr('原授权与当前查询能力不匹配，请单独确认。')}</small>
      )}
      <div className="skill-meta">
        <span>{skill.name}</span>
        <span>{tr('额外排除 {0} 个群', skill.excluded.length)}</span>
        <button className="link" onClick={edit}>
          <UsersRound size={15} />
          {tr('设置群聊查询')}
        </button>
      </div>
    </article>
  )
}
