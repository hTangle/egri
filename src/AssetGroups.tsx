import { tr } from './i18n.ts'
import { useState } from 'react'
import { groupIdPattern, type AssetGroups, type AssetKind, type TeamView } from '../team.ts'
import { toggleKey } from './Grants.tsx'

function scopeLabel(excluded?: string[], detail = false) {
  if (!excluded) return tr('不向群聊开放')
  return (
    tr('所有已启用的群') +
    (excluded.length
      ? tr(' · 排除 ') + (detail ? excluded.join(tr('、')) : excluded.length + tr(' 个群'))
      : '')
  )
}

export function groupAudience(
  view: TeamView,
  kind: AssetKind,
  v: AssetGroups & { groupsExpired?: boolean },
  detail = false,
) {
  if (v.groupsExpired) return tr('原群授权已失效，请修订后重新授权')
  if (!v.groupMode)
    return detail ? v.groups.join(tr('、')) : v.groups.length ? v.groups.length + tr(' 个群') : ''
  if (v.groupMode === 'all') return scopeLabel(v.excludedGroups ?? [], detail)
  const defaults = view.groupDefaults?.[kind]
  const effective = defaults?.enabled
    ? [...new Set([...defaults.excluded, ...(v.excludedGroups ?? [])])]
    : undefined
  return tr('跟随默认 · ') + scopeLabel(effective, detail)
}

type PickerProps = {
  view: TeamView
  selected: string[]
  change: (ids: string[]) => void
  input: string
  typeId: (id: string) => void
  exclude: boolean
  inherited?: string[]
}

export function Picker({ view, selected, change, input, typeId, exclude, inherited = [] }: PickerProps) {
  const choices = [...new Set([...selected, ...inherited, ...view.groups.map((g) => g.chat)])]
  const limit = exclude ? 200 : 20
  const add = exclude ? tr('排除群') : tr('添加群')
  const id = input.trim()
  const valid =
    groupIdPattern.test(id) && !selected.includes(id) && !inherited.includes(id) && selected.length < limit
  return (
    <>
      {view.personal && (
        <small>
          {exclude ? tr('勾选要排除的群') : tr('勾选允许使用的群')} {tr('· 已选')} {selected.length} /{' '}
          {limit}
        </small>
      )}
      {!choices.length && !exclude && view.personal && !view.allowGroupId && (
        <small>{tr('暂无可选群，请先在「群规则」启用群问答。')}</small>
      )}
      {!!choices.length && (
        <div className="asset-chats">
          {choices.map((chat) => {
            const locked = inherited.includes(chat)
            return (
              <label className="check" key={chat}>
                <input
                  type="checkbox"
                  checked={locked || selected.includes(chat)}
                  disabled={locked || (!selected.includes(chat) && selected.length >= limit)}
                  onChange={() => change(toggleKey(selected, chat))}
                />
                {exclude ? tr('排除群') : tr('群')} · {chat}
                {locked ? tr('（默认已排除）') : ''}
              </label>
            )
          })}
        </div>
      )}
      {(exclude || view.allowGroupId) && (
        <div className="team-bar">
          <input
            className="grow"
            aria-label={tr('飞书群 ID')}
            placeholder={exclude ? tr('要排除的群 ID（oc_…）') : tr('其他启用问答的群 ID（oc_…）')}
            value={input}
            maxLength={160}
            onChange={(e) => typeId(e.target.value)}
          />
          <button
            className="btn"
            type="button"
            disabled={!valid}
            onClick={() => {
              change([...selected, id])
              typeId('')
            }}
          >
            {add}
          </button>
        </div>
      )}
      {id && (
        <small>
          {tr('请核对群 ID 后点击「')}
          {add}
          {tr('」，或清空输入框。不会联系飞书验证群 ID。')}
        </small>
      )}
    </>
  )
}

type DefaultProps = {
  view: TeamView
  kind: AssetKind
  save: (fields: object) => Promise<boolean>
}

export function GroupDefault(props: DefaultProps) {
  const initial = props.view.groupDefaults?.[props.kind]
  return (
    <details className="team-panel">
      <summary>
        {tr('默认群聊范围')} <small>{scopeLabel(initial?.enabled ? initial.excluded : undefined)}</small>
      </summary>
      <GroupDefaultForm {...props} />
    </details>
  )
}

export function GroupDefaultForm({ view, kind, save }: DefaultProps) {
  const initial = view.groupDefaults?.[kind]
  const [enabled, enable] = useState(initial?.enabled ?? false)
  const [excluded, change] = useState(initial?.excluded ?? [])
  const [input, typeId] = useState('')
  const count = view.assets.filter((a) => {
    const active = a.active && a.versions[a.active - 1]
    return a.kind === kind && active && !active.groupsExpired && active.groupMode === 'default'
  }).length
  return (
    <div className="stack">
      <label className="check">
        <input
          type="checkbox"
          checked={enabled}
          onChange={() => {
            enable(!enabled)
            typeId('')
          }}
        />
        {tr('默认对所有已启用的群开放')}
      </label>
      <small>
        {tr('保存后立即更新')} {count} {tr('项跟随默认范围的')}
        {kind === 'skill' ? tr('文字技能') : tr('文档')}
        {tr('。')}
        {kind === 'skill' && view.localSkills && tr('所有已授权的本机 Skills 也会同步调整。')}
        {tr(
          '开启后新建条目默认跟随，今后启用的群也可使用。关闭后保留排除名单。私聊和单独设置范围的条目不变。',
        )}
      </small>
      {enabled && <Picker {...{ view, selected: excluded, change, input, typeId }} exclude />}
      <div className="team-bar">
        <button
          className="btn primary"
          disabled={!!input.trim()}
          onClick={() => save({ action: 'groupDefault', kind, enabled, excluded })}
        >
          {tr('保存默认范围')}
        </button>
      </div>
    </div>
  )
}

export function AssetGroupPicker({
  view,
  value,
  change,
  input,
  typeId,
}: {
  view: TeamView
  value: AssetGroups & { kind: AssetKind }
  change: (v: AssetGroups) => void
  input: string
  typeId: (s: string) => void
}) {
  const rule = view.groupDefaults?.[value.kind]
  const defaults = rule?.enabled ? rule.excluded : undefined
  const mode = value.groupMode
  const excluded = value.excludedGroups ?? []
  return (
    <>
      {view.personal && (
        <>
          <label>
            {tr('群聊范围')}
            <select
              disabled={!!input.trim()}
              value={mode ?? 'selected'}
              onChange={(e) => {
                const next = e.target.value
                change({
                  ...value,
                  groupMode: next === 'selected' ? undefined : (next as AssetGroups['groupMode']),
                })
              }}
            >
              <option value="selected">{tr('仅指定群（不选则不共享）')}</option>
              <option value="default">
                {tr('跟随默认 ·')} {scopeLabel(defaults)}
              </option>
              <option value="all">{tr('所有已启用的群（独立设置）')}</option>
            </select>
          </label>
          <small>
            {mode === 'default'
              ? tr('默认范围变更会同步生效，本条目还可以额外排除群。')
              : mode === 'all'
                ? tr('包括今后启用的群，不受默认排除名单限制。')
                : tr('只有勾选的群可使用。')}
            {tr('群内答复全群可见，发布不会向群发消息。')}
          </small>
        </>
      )}
      <Picker
        {...{ view, input, typeId }}
        exclude={!!mode}
        inherited={mode === 'default' ? defaults : undefined}
        selected={mode ? excluded : value.groups}
        change={(ids) => change(mode ? { ...value, excludedGroups: ids } : { ...value, groups: ids })}
      />
    </>
  )
}
