import { tr } from './i18n.ts'
import { PageState } from './PageState.tsx'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { RefreshCw, Search, ShieldCheck, SlidersHorizontal, UsersRound } from 'lucide-react'
import type { LocalSkill, TeamView } from '../team.ts'
import { GroupDefaultForm, Picker } from './AssetGroups.tsx'
import { toggleKey } from './Grants.tsx'
import { EnvironmentSkillCard, SkillCard } from './SkillCard.tsx'
import { Dialog } from './ui.tsx'
import './local-skills.css'

type Props = {
  view: TeamView
  save: (fields: object) => Promise<boolean>
  refresh: () => void
  version: number
}
const filters = {
  get all() {
    return tr('全部')
  },
  get available() {
    return tr('未授权')
  },
  get granted() {
    return tr('已授权')
  },
  get attention() {
    return tr('需处理')
  },
} as const
type Filter = keyof typeof filters
function matches(skill: LocalSkill, filter: Filter) {
  if (filter === 'attention') return skill.status === 'changed' || skill.status === 'missing'
  return filter === 'all' || skill.status === filter
}

export function LocalSkills({ view, save, refresh, version }: Props) {
  const [entries, set] = useState<LocalSkill[]>()
  const [error, fail] = useState('')
  const [search, filter] = useState('')
  const [status, setStatus] = useState<Filter>('all')
  const [chosen, select] = useState<string[]>([])
  const [editing, edit] = useState<LocalSkill | 'batch' | 'default'>()
  const [batch, setBatch] = useState<string[]>([])
  const scroller = useRef<HTMLDivElement>(null)
  const scrollTop = useRef(0)
  const all = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const controller = new AbortController()
    set(undefined)
    fail('')
    select([])
    edit(undefined)
    setBatch([])
    fetch('/api/team/local-skills?bot=' + encodeURIComponent(view.id), {
      signal: controller.signal,
      cache: 'no-store',
    })
      .then(async (response) => {
        const data = await response.json()
        if (!response.ok)
          throw Error(
            typeof data.error === 'string' && data.error ? tr(data.error) : tr('无法读取本机技能'),
          )
        if (data.revision !== view.revision) throw Error(tr('配置已变化，请刷新后重新核对。'))
        if (!controller.signal.aborted) set(data.skills)
      })
      .catch((e) => {
        if (!controller.signal.aborted) fail(e.message)
      })
    return () => controller.abort()
  }, [view.id, view.revision, version])
  useLayoutEffect(() => {
    if (entries && scroller.current) scroller.current.scrollTop = scrollTop.current
  }, [entries])
  const defaults = view.groupDefaults?.skill
  const skills = entries ?? []
  const keyword = search.trim().toLowerCase()
  const results = keyword
    ? skills.filter((s) =>
        [s.name, s.description, s.source, s.environment?.label].join(' ').toLowerCase().includes(keyword),
      )
    : skills
  const rows = results.filter((s) => matches(s, status))
  const selectable = rows.filter((s) => !s.environment)
  const grants = selectable.filter(
    (s) => chosen.includes(s.name) && ['available', 'changed'].includes(s.status),
  )
  const revokes = selectable.filter((s) => chosen.includes(s.name) && s.status !== 'available')
  const selectedAll = selectable.length > 0 && chosen.length === selectable.length
  useEffect(() => {
    if (all.current) all.current.indeterminate = chosen.length > 0 && !selectedAll
  }, [chosen, selectedAll])
  function changeFilter(text: string, next: Filter) {
    if (text === search && next === status) return
    filter(text)
    setStatus(next)
    select([])
    setBatch([])
    scrollTop.current = 0
    scroller.current?.scrollTo(0, 0)
  }
  function choose(next: string[]) {
    select(next)
    if (!next.length) setBatch([])
  }
  const apply = (mode: 'grant' | 'revoke' | 'exclude', list: LocalSkill[], excluded?: string[]) =>
    save({
      action: 'groupSkills',
      mode,
      environment: list.length === 1 && list[0].environment ? true : undefined,
      items: list.map(({ name, digest }) => ({ name, digest })),
      excluded,
    })
  return (
    <section className="skill-library" aria-label={tr('本机技能授权')}>
      <div className="skill-tools">
        <div className="skill-search">
          <Search size={16} />
          <input
            type="search"
            aria-label={tr('搜索本机技能')}
            placeholder={tr('搜索技能名称、来源或说明')}
            value={search}
            onChange={(e) => changeFilter(e.target.value, status)}
          />
        </div>
        <button
          className="btn skill-refresh"
          aria-label={tr('重新扫描')}
          title={tr('重新扫描')}
          onClick={refresh}
        >
          <RefreshCw />
          <span>{tr('重新扫描')}</span>
        </button>
        <div className="skill-filters" role="group" aria-label={tr('按授权状态筛选')}>
          {(Object.keys(filters) as Filter[]).map((key) => (
            <button key={key} aria-pressed={status === key} onClick={() => changeFilter(search, key)}>
              {filters[key]} <span>{results.filter((s) => matches(s, key)).length}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="skill-scope">
        <ShieldCheck size={16} />
        <span>
          {defaults?.enabled
            ? tr('群聊只读 · 所有已启用的群') +
              (defaults.excluded.length ? tr('，默认排除 ') + defaults.excluded.length + tr(' 个群') : '')
            : tr('群共享已关闭，授权后仍需开启')}
        </span>
        <button className="link" onClick={() => edit('default')}>
          <SlidersHorizontal size={14} />
          {tr('设置范围')}
        </button>
        <span className="skill-privacy">
          {tr('群成员可查看已授权的技能说明和参考文档，不能执行脚本或命令。')}
        </span>
      </div>
      <div
        className="skill-scroll"
        ref={scroller}
        aria-label={tr('技能卡片')}
        role="region"
        onScroll={(e) => {
          if (entries) scrollTop.current = e.currentTarget.scrollTop
        }}
      >
        {error ? (
          <PageState kind="error" title={tr('暂时无法读取本机技能')} detail={error} action={refresh} />
        ) : !entries ? (
          <PageState title={tr('正在发现本机技能…')} />
        ) : !rows.length ? (
          <div className="skill-empty">
            <p>{skills.length ? tr('没有符合条件的技能') : tr('未发现可供模型调用的本机技能')}</p>
            {!!skills.length && (
              <button className="link" onClick={() => changeFilter('', 'all')}>
                {tr('清除筛选')}
              </button>
            )}
          </div>
        ) : (
          <div className="skill-cards">
            {rows.map((s) =>
              s.environment ? (
                <EnvironmentSkillCard
                  key={s.name}
                  skill={s}
                  environment={s.environment}
                  shared={!!defaults?.enabled}
                  edit={() => edit(s)}
                />
              ) : (
                <SkillCard
                  key={s.name}
                  skill={s}
                  selected={chosen.includes(s.name)}
                  toggle={() => choose(toggleKey(chosen, s.name))}
                  edit={() => edit(s)}
                />
              ),
            )}
          </div>
        )}
      </div>
      <div className="skill-actions">
        <label className="check">
          <input
            ref={all}
            type="checkbox"
            disabled={!selectable.length}
            checked={selectedAll}
            onChange={() => choose(selectedAll ? [] : selectable.map((s) => s.name))}
          />
          {tr('全选当前结果')}
        </label>
        <span className="skill-count" aria-live="polite">
          {tr('已选')} {chosen.length} {tr('项')}
        </span>
        {!!grants.length && (
          <button className="link" aria-label={tr('本次授权额外排除群')} onClick={() => edit('batch')}>
            <UsersRound size={15} />
            {tr('额外排除群')}
            {batch.length ? tr('（{0}）', batch.length) : ''}
          </button>
        )}
        <div className="skill-buttons">
          <button
            className="btn"
            disabled={!revokes.length || revokes.length > 200}
            onClick={() => apply('revoke', revokes)}
          >
            {tr('撤销授权（{0}）', revokes.length)}
          </button>
          <button
            className="btn primary"
            disabled={!grants.length || grants.length > 200}
            onClick={() => apply('grant', grants, batch)}
          >
            {tr('批量授权（{0}）', grants.length)}
          </button>
        </div>
        {Math.max(grants.length, revokes.length) > 200 && (
          <small role="alert">{tr('每次最多操作 200 项，请先筛选。')}</small>
        )}
      </div>
      {editing === 'default' ? (
        <Dialog title={tr('技能默认群聊范围')} onDismiss={() => edit(undefined)}>
          <div className="body">
            <GroupDefaultForm view={view} kind="skill" save={save} />
          </div>
        </Dialog>
      ) : (
        editing && (
          <Exclusions
            view={view}
            skill={editing}
            batch={batch}
            close={() => edit(undefined)}
            submit={(value, enabled) => {
              if (editing === 'batch') {
                setBatch(value)
                edit(undefined)
              } else if (editing.environment && !enabled) void apply('revoke', [editing])
              else
                void apply(
                  editing.environment && editing.status !== 'granted' ? 'grant' : 'exclude',
                  [editing],
                  value,
                )
            }}
          />
        )
      )}
    </section>
  )
}

function Exclusions({
  view,
  skill,
  batch,
  close,
  submit,
}: {
  view: TeamView
  skill: LocalSkill | 'batch'
  batch: string[]
  close: () => void
  submit: (value: string[], enabled: boolean) => void
}) {
  const [value, change] = useState(skill === 'batch' ? batch : skill.excluded)
  const [input, typeId] = useState('')
  const env = skill !== 'batch' ? skill.environment : undefined
  const [enabled, enable] = useState(skill !== 'batch' && skill.status === 'granted')
  return (
    <Dialog
      title={env ? tr('设置群聊查询') : skill === 'batch' ? tr('本次授权额外排除群') : tr('设置排除群')}
      onDismiss={close}
    >
      <div className="body stack">
        {skill === 'batch' ? (
          <p>{tr('仅对本次批量授权生效。重新授权会保留原有排除名单。')}</p>
        ) : (
          <strong>{skill.name}</strong>
        )}
        {env && (
          <>
            <label className="check">
              <input
                type="checkbox"
                checked={enabled}
                disabled={!env.verified}
                onChange={(e) => enable(e.target.checked)}
              />
              {tr('允许群聊只读查询环境')}
            </label>
            <small>{tr('跟随技能默认群聊范围，包含以后启用的群。可在下方额外排除。')}</small>
            {!view.groupDefaults?.skill?.enabled && <small>{tr('群共享已关闭，授权后仍需开启')}</small>}
            {!env.verified && (
              <small>{tr('请核对环境插件、技能安装及脚本指纹。校验通过后才能授权。')}</small>
            )}
          </>
        )}
        {(!env || enabled) && (
          <Picker
            view={view}
            selected={value}
            change={change}
            input={input}
            typeId={typeId}
            exclude
            inherited={view.groupDefaults?.skill?.excluded}
          />
        )}
        <div className="team-bar">
          <button
            className="btn primary"
            disabled={env && !enabled ? !env.saved : !!input.trim()}
            onClick={() => submit(value, enabled)}
          >
            {env
              ? !enabled && env.saved
                ? tr('撤销授权')
                : tr('保存设置')
              : skill === 'batch'
                ? tr('完成')
                : tr('保存排除名单')}
          </button>
          <button className="btn" onClick={close}>
            {tr('取消')}
          </button>
        </div>
      </div>
    </Dialog>
  )
}
