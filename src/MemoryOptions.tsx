import { tr } from './i18n.ts'
import { useState, type Ref } from 'react'
import { BookPlus, LockKeyhole, MessagesSquare } from 'lucide-react'
import { botRight } from '../shared.ts'
import type { AgentMemory, PrivateSkill } from '../shared.ts'
import { useUI } from './ui.tsx'

export function RelationFields({
  text,
  write,
  field,
}: {
  text: string
  write: (value: string) => void
  field: Ref<HTMLInputElement>
}) {
  const parts = text.split('｜')
  return (
    <div className="relation-fields">
      {[tr('主体'), tr('关系'), tr('对象')].map((label, i) => (
        <label key={label}>
          {label}
          <input
            ref={i === 0 ? field : undefined}
            required
            maxLength={100}
            value={parts[i] ?? ''}
            placeholder={[tr('林岚'), tr('负责'), tr('北辰项目')][i]}
            onChange={(e) => {
              const values = [0, 1, 2].map((n) => parts[n] ?? '')
              values[i] = e.target.value.replace(/[｜|]/g, '')
              write(values.join('｜'))
            }}
          />
        </label>
      ))}
      <small>{tr('仅描述关系，不授予任何权限。私聊中请明确说“请记住林岚负责北辰项目”。')}</small>
    </div>
  )
}

export function MemoryOptions({
  item,
  bot,
  paused,
  disabled,
  reload,
}: {
  item: AgentMemory
  bot: string
  paused: boolean
  disabled: boolean
  reload: () => void
}) {
  const { act, data, open } = useUI()
  const [target, select] = useState('')
  const teams = [
    ...new Map(
      [...data.bots.filter((b) => b.backend !== 'personal'), ...(data.managedBots ?? [])]
        .filter((b) => botRight(data.me, b.id, 'skill'))
        .map((b) => [b.id, b]),
    ).values(),
  ]
  const [editing, edit] = useState(false)
  const [busy, setBusy] = useState(false)
  const [name, rename] = useState(item.skill?.name ?? '')
  const [content, write] = useState(item.skill?.content ?? item.text)
  const locked = busy || disabled
  const local = !!item.localOnly
  async function save(
    change: { action: 'access'; localOnly: boolean } | { action: 'skill'; skill: PrivateSkill | null },
  ) {
    if (locked) return
    setBusy(true)
    try {
      const result = await act('private-memory', { bot, id: item.id, updated: item.updated, ...change })
      if (result) edit(false)
      reload()
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <div className="memory-scope">
        <label>
          {local ? <LockKeyhole size={13} /> : <MessagesSquare size={13} />}
          <select
            aria-label={tr('记忆可见范围')}
            disabled={locked || editing}
            value={local ? 'local' : 'private'}
            onChange={(e) => save({ action: 'access', localOnly: e.target.value === 'local' })}
          >
            <option value="local">{tr('仅本地')}</option>
            <option value="private">{tr('本人私聊')}</option>
          </select>
        </label>
        {item.kind === 'lesson' && !editing && (
          <button
            type="button"
            className="link"
            disabled={locked || (!item.skill && (local || paused))}
            onClick={() => {
              rename(item.skill?.name ?? '')
              write(item.skill?.content ?? item.text)
              edit(true)
            }}
          >
            <BookPlus size={14} />
            {item.skill ? tr('私聊技能 · ') + item.skill.name : tr('转为私聊技能')}
          </button>
        )}
      </div>
      {item.skill &&
        !local &&
        !paused &&
        !editing &&
        data.me.id === 'admin' &&
        data.bots.some((b) => b.id === bot && b.backend === 'personal') && (
          <button
            type="button"
            className="btn"
            disabled={locked}
            onClick={() => open({ type: 'team', id: bot, answer: item.skill!.content })}
          >
            {tr('起草可发布技能')}
          </button>
        )}
      {item.skill && !local && !paused && !!teams.length && !editing && (
        <details className="team-panel">
          <summary>{tr('转为团队技能草稿')}</summary>
          <small>
            {tr(
              '只复制技能说明，原记忆不随草稿共享。请在下一步去除私人信息。保存后团队编辑和审核人可见，发布前不会用于答复。',
            )}
          </small>
          <select aria-label={tr('目标团队智能体')} value={target} onChange={(e) => select(e.target.value)}>
            <option value="">{tr('请选择团队智能体')}</option>
            {teams.map((b) => (
              <option value={b.id} key={b.id}>
                {b.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="btn"
            disabled={locked || !target}
            onClick={() => open({ type: 'team', id: target, answer: item.skill!.content })}
          >
            {tr('核对技能草稿')}
          </button>
        </details>
      )}
      {editing && (
        <form
          className="memory-tip private-skill"
          onSubmit={(e) => {
            e.preventDefault()
            void save({ action: 'skill', skill: { name, content } })
          }}
        >
          <strong>{tr('从经验创建私聊技能')}</strong>
          <small>
            {tr(
              '只在你与此智能体的普通私聊中按需使用。不发布到群或共享技能，不运行脚本。编辑原经验会移除关联技能。',
            )}
          </small>
          <label>
            {tr('私聊技能名称')}
            <input
              required
              minLength={2}
              maxLength={48}
              placeholder={tr('例如，发版检查')}
              value={name}
              onChange={(e) => rename(e.target.value)}
            />
          </label>
          <label>
            {tr('使用方法')}
            <textarea
              required
              rows={3}
              maxLength={360}
              value={content}
              onChange={(e) => write(e.target.value)}
            />
          </label>
          <small>
            {local || paused
              ? tr('已暂停。恢复本人私聊并开启记忆后可修改。')
              : tr('可在提问中点名使用。移除技能会保留原经验。')}
          </small>
          <div className="memory-tools">
            {item.skill && (
              <button
                type="button"
                className="link danger"
                disabled={locked}
                onClick={() => save({ action: 'skill', skill: null })}
              >
                {tr('移除技能')}
              </button>
            )}
            <button type="button" className="btn" onClick={() => edit(false)}>
              {tr('取消')}
            </button>
            <button
              className="btn primary"
              disabled={locked || paused || local || name.trim().length < 2 || !content.trim()}
            >
              {tr('保存私聊技能')}
            </button>
          </div>
        </form>
      )}
    </>
  )
}
