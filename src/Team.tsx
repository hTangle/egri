import { dateLocale, tr } from './i18n.ts'
import { PageState } from './PageState.tsx'
import { useEffect, useState } from 'react'
import { BookOpen, Boxes, FileUp, History, ShieldCheck, Workflow } from 'lucide-react'
import { replyNames, type Bot } from '../shared.ts'
import { assetState, type AssetGroups, type TeamView, type AssetKind, type AssetRevision } from '../team.ts'
import { Dialog, useUI, Badge, Toggle } from './ui.tsx'
import { AssetGroupPicker, GroupDefault, groupAudience } from './AssetGroups.tsx'
import { LocalSkills } from './LocalSkills.tsx'
import { toggleKey } from './Grants.tsx'

type Save = (fields: object) => Promise<boolean>
type Draft = AssetGroups & {
  name: string
  content: string
  kind: AssetKind
  private: boolean
  asset?: string
  revision?: string
}
const labels = {
  get knowledge() {
    return tr('知识库')
  },
  get local() {
    return tr('本机 Skills')
  },
  get skill() {
    return tr('技能')
  },
  get audit() {
    return tr('审核与发布')
  },
  get manage() {
    return tr('管理范围')
  },
}
const actions: Record<string, string> = {
  get draft() {
    return tr('起草')
  },
  get submit() {
    return tr('提交')
  },
  get approve() {
    return tr('审核通过')
  },
  get reject() {
    return tr('退回')
  },
  get publish() {
    return tr('发布')
  },
  get directPublish() {
    return tr('管理员直接发布')
  },
  get directRollback() {
    return tr('管理员直接回滚')
  },
  get requireReview() {
    return tr('开启独立审核')
  },
  get allowDirect() {
    return tr('允许管理员直接发布和回滚')
  },
  get rollback() {
    return tr('切换版本')
  },
  get withdraw() {
    return tr('下线')
  },
  get configure() {
    return tr('更新基本配置')
  },
  get members() {
    return tr('更新使用人')
  },
  get groups() {
    return tr('更新群规则')
  },
  get setGroupDefault() {
    return tr('设置默认群范围')
  },
  get resetGroupDefault() {
    return tr('关闭默认群共享')
  },
  get grantLocal() {
    return tr('授权群聊使用本机技能')
  },
  get revokeLocal() {
    return tr('撤销本机技能群授权')
  },
  get excludeLocal() {
    return tr('更新本机技能排除群')
  },
}
export default function Team({ id, answer }: { id: string; answer?: string }) {
  const { act, data, notify } = useUI()
  const [v, set] = useState<TeamView>()
  const [failed, error] = useState('')
  const [version, bump] = useState(0)
  const [busy, wait] = useState(false)
  const [draft, edit] = useState<Draft | undefined>(
    answer ? { kind: 'skill', name: '', content: answer, groups: [], private: true } : undefined,
  )
  const [tab, choose] = useState<keyof typeof labels | undefined>(answer ? 'skill' : undefined)
  const [filter, query] = useState('')
  const [focus, select] = useState('')
  const allowed = data.me.role === 'admin' || data.managedBots?.some((b) => b.id === id)
  useEffect(() => {
    if (!allowed) return
    const c = new AbortController()
    fetch('/api/team?bot=' + encodeURIComponent(id), { signal: c.signal, cache: 'no-store' })
      .then(async (r) => {
        const json = await r.json()
        if (!r.ok) throw Error(tr(json.error || '读取失败'))
        if (!c.signal.aborted) {
          set(json)
          error('')
        }
      })
      .catch((e) => {
        if (!c.signal.aborted) {
          error(e.message)
          set(undefined)
        }
      })
    return () => c.abort()
  }, [id, version, allowed, data.me.grantVersion])
  if (!allowed || !v || failed)
    return (
      <Dialog
        title={tr('团队资料')}
        drawer={data.bots.some((b) => b.id === id && b.backend === 'personal')}
      >
        <div className="body">
          {!allowed ? (
            <PageState kind="locked" title={tr('管理授权已变更')} />
          ) : failed ? (
            <PageState
              kind="error"
              title={tr('暂时无法读取资料')}
              detail={failed}
              action={() => {
                error('')
                bump((v) => v + 1)
              }}
            />
          ) : (
            <PageState title={tr('正在读取资料…')} />
          )}
        </div>
      </Dialog>
    )
  const view = v
  const admin = data.me.role === 'admin'
  const direct = admin && view.reviewRequired === false
  const has = (k: AssetKind) => view.rights.includes(k)
  const audit = view.rights.some((r) => r === 'review' || r === 'publish')
  const options = (['knowledge', 'local', 'skill', 'audit', 'manage'] as const).filter((t) => {
    if (t === 'local') return view.personal && view.localSkills
    if (t === 'audit') return audit
    if (t === 'manage')
      return view.rights.some((r) => r === 'groups' || r === 'members' || r === 'configure')
    return audit || has(t)
  })
  const active = tab && options.includes(tab) ? tab : options[0]
  const rows = view.assets.filter(
    (a) => (active === 'audit' || active === a.kind) && a.name.toLowerCase().includes(filter.toLowerCase()),
  )
  const save: Save = async (fields) => {
    if (busy) return false
    wait(true)
    try {
      const ok = await act('team', { bot: id, revision: view.revision, ...fields })
      bump((n) => n + 1)
      if (ok) {
        edit(undefined)
        notify(tr('已保存'))
        return true
      }
      return false
    } finally {
      wait(false)
    }
  }
  return (
    <Dialog
      title={view.name + (view.personal ? tr(' · 知识库与技能') : tr(' · 团队资料'))}
      wide
      drawer={view.personal}
    >
      <div className={'body stack team' + (!draft && active === 'local' ? ' local-catalog' : '')}>
        <fieldset disabled={busy}>
          {draft ? (
            <Editor view={view} draft={draft} edit={edit} save={save} direct={direct} />
          ) : (
            <>
              <div className="team-bar asset-tabs">
                {options.map((t) => {
                  const Icon = {
                    knowledge: BookOpen,
                    local: Boxes,
                    skill: Workflow,
                    audit: ShieldCheck,
                    manage: History,
                  }[t]
                  return (
                    <button
                      className={'btn ' + (active === t ? 'selected' : '')}
                      aria-pressed={active === t}
                      key={t}
                      onClick={() => {
                        choose(t)
                        query('')
                        select('')
                      }}
                    >
                      <Icon size={16} />
                      {view.personal && t === 'audit'
                        ? tr('发布记录')
                        : t === 'skill' && view.localSkills
                          ? tr('文字技能')
                          : labels[t]}
                    </button>
                  )
                })}
              </div>
              {active === 'local' ? (
                <LocalSkills version={version} view={view} save={save} refresh={() => bump((n) => n + 1)} />
              ) : active === 'manage' ? (
                <Scope key={view.revision} view={view} save={save} />
              ) : (
                <>
                  {view.personal && active !== 'audit' && (
                    <GroupDefault key={active + view.revision} view={view} kind={active} save={save} />
                  )}
                  {admin && !view.personal && (
                    <section className="team-policy">
                      <div>
                        <strong>{tr('发布和回滚需独立审核')}</strong>
                        <small>
                          {view.reviewRequired
                            ? tr('知识库和技能须由作者以外的人审核。单人使用可关闭。')
                            : tr('系统管理员可直接发布和回滚。其他成员仍需独立审核。')}
                        </small>
                      </div>
                      <Toggle
                        label={tr('发布和回滚需独立审核')}
                        on={view.reviewRequired}
                        change={(required) => void save({ action: 'policy', required })}
                      />
                    </section>
                  )}
                  {active === 'audit' ? (
                    !admin && <small>{tr('请核对内容和使用范围。作者不能通过自己的版本。')}</small>
                  ) : (
                    <small>
                      {active === 'skill'
                        ? tr('文字技能随每次问答提供，不会安装脚本或授予工具权限。')
                        : tr('支持导入 Markdown 和纯文本。发布后按问题在本地检索，引用附带版本和行号。')}
                    </small>
                  )}
                  <div className="team-bar">
                    <input
                      className="grow"
                      type="search"
                      placeholder={tr('搜索条目名称')}
                      value={filter}
                      onChange={(e) => query(e.target.value)}
                    />
                    {active !== 'audit' && has(active) && (
                      <button
                        className="btn primary"
                        onClick={() =>
                          edit({
                            kind: active,
                            name: '',
                            content: '',
                            groups: [],
                            private: true,
                            groupMode: view.groupDefaults?.[active]?.enabled ? 'default' : undefined,
                          })
                        }
                      >
                        {active === 'knowledge' ? tr('导入文档') : tr('新建技能')}
                      </button>
                    )}
                    <button className="btn" onClick={() => bump((n) => n + 1)}>
                      {tr('刷新')}
                    </button>
                  </div>
                  {!rows.length && (
                    <PageState
                      kind="empty"
                      title={filter ? tr('当前没有匹配的条目。') : tr('还没有条目')}
                      action={filter ? () => query('') : undefined}
                      label={tr('清除筛选')}
                    />
                  )}
                  {rows.map((item) => {
                    const last = item.versions.at(-1)!
                    const base =
                      view.personal && last.state === 'published' && item.active
                        ? item.versions[item.active - 1]
                        : last
                    return (
                      <details
                        className="team-panel"
                        key={item.id}
                        open={focus === item.id}
                        onToggle={(e) => {
                          if (e.currentTarget.open) select(item.id)
                        }}
                      >
                        <summary>
                          {item.name}{' '}
                          <small>
                            {item.kind === 'skill' ? tr('技能') : tr('文档')} ·{' '}
                            {item.active ? tr('生效 v') + item.active : tr('未上线')}
                          </small>{' '}
                          {view.personal && item.active && (
                            <small>{audience(view, item.kind, item.versions[item.active - 1])}</small>
                          )}
                          <Badge state={last.state === 'pending' ? 'warn' : 'gray'}>
                            v{last.version} {tr(assetState[last.state])}
                          </Badge>
                        </summary>
                        {focus === item.id && (
                          <>
                            {has(item.kind) &&
                              (['published', 'rejected'].includes(last.state) ||
                                (last.state === 'draft' && last.author === data.me.id)) && (
                                <button
                                  className="btn"
                                  onClick={() =>
                                    edit({
                                      name: item.name,
                                      kind: item.kind,
                                      private: base.private,
                                      groups: base.groupsExpired ? [] : base.groups,
                                      groupMode: base.groupsExpired ? undefined : base.groupMode,
                                      excludedGroups: base.groupsExpired ? undefined : base.excludedGroups,
                                      content: base.content,
                                      revision: item.revision,
                                      asset: item.id,
                                    })
                                  }
                                >
                                  {tr('修订内容')}
                                </button>
                              )}
                            {[...item.versions].reverse().map((ver) => (
                              <Version
                                key={view.revision + '-' + item.revision + '-' + ver.version}
                                view={view}
                                item={item}
                                ver={ver}
                                save={save}
                                direct={direct}
                              />
                            ))}
                          </>
                        )}
                      </details>
                    )
                  })}
                  {active === 'audit' && (
                    <details>
                      <summary>{tr('最近操作记录')}</summary>
                      {view.events.map((e, i) => (
                        <p key={i}>
                          <small>
                            {new Date(e.time).toLocaleString(dateLocale())} · {e.actor}
                          </small>{' '}
                          {actions[e.action]} {e.name} {e.version ? 'v' + e.version : ''}
                        </p>
                      ))}
                    </details>
                  )}
                </>
              )}
            </>
          )}
        </fieldset>
      </div>
    </Dialog>
  )
}
function audience(view: TeamView, kind: AssetKind, v: AssetRevision) {
  return (
    [v.private && tr('本人私聊'), groupAudience(view, kind, v)].filter(Boolean).join(' · ') ||
    tr('无可用范围')
  )
}
function Editor({
  view,
  direct,
  draft: d,
  edit,
  save,
}: {
  view: TeamView
  direct: boolean
  draft: Draft
  edit: (d?: Draft) => void
  save: Save
}) {
  const { notify } = useUI()
  const [chat, setChat] = useState('')
  const [revision, reset] = useState(view.revision)
  const stale = view.personal && revision !== view.revision
  const fields = {
    ...d,
    action: 'draft',
    groups: d.groupMode ? [] : d.groups,
    excludedGroups: d.groupMode ? d.excludedGroups : undefined,
  }
  const hasAudience =
    d.private ||
    (d.groupMode === 'default'
      ? !!view.groupDefaults?.[d.kind]?.enabled
      : d.groupMode === 'all' || d.groups.length > 0)
  const doc = d.kind === 'knowledge'
  const max = doc ? 200000 : 6000
  const invalid =
    !d.content.trim() || d.content.length > max || !d.name.trim() || !hasAudience || stale || !!chat.trim()
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault()
        if (!invalid) void save(fields)
      }}
    >
      <label>
        {doc ? tr('文档名称') : tr('技能名称')}
        <input
          value={d.name}
          readOnly={!!d.asset}
          maxLength={90}
          required
          onChange={(e) => edit({ ...d, name: e.target.value })}
        />
      </label>
      {doc && (
        <label>
          <span>
            <FileUp size={16} /> {tr('导入 UTF-8 文档')}
          </span>
          <input
            type="file"
            accept=".md,.txt,.markdown"
            onChange={async (e) => {
              const file = e.target.files?.[0]
              if (!file) return
              if (file.size > 800000 || !/[.](txt|md|markdown)$/i.test(file.name))
                return notify(tr('请选择不超过 800 KB 的 Markdown 或文本文件'))
              try {
                const content = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
                if (content.length > max || content.includes('\0'))
                  return notify(tr('文档格式或长度不符合要求'))
                edit({ ...d, name: d.name || file.name, content })
              } catch {
                notify(tr('请检查文件编码并使用 UTF-8'))
              }
            }}
          />
        </label>
      )}
      <label>
        {doc ? tr('文档内容') : tr('技能说明')}
        <textarea
          rows={9}
          required
          maxLength={max}
          value={d.content}
          onChange={(e) => edit({ ...d, content: e.target.value })}
        />
      </label>
      <small>
        {view.personal
          ? tr('请移除凭据和不应公开的内容。')
          : tr('只提交允许团队审核的内容，请移除个人信息和凭据。')}
        {d.content.length} / {max}
      </small>
      <section className="team-panel stack">
        <strong>{tr('发布后的使用范围')}</strong>
        <label className="check">
          <input type="checkbox" checked={d.private} onChange={() => edit({ ...d, private: !d.private })} />
          {view.personal ? tr('本人私聊（工作台与飞书）') : tr('获授权的咨询用户（工作台与私聊）')}
        </label>
        <AssetGroupPicker
          view={view}
          value={d}
          input={chat}
          typeId={setChat}
          change={(g) => edit({ ...d, ...g })}
        />
        {!hasAudience && <small>{tr('至少选择一个可用范围。')}</small>}
        {stale && (
          <div className="team-bar">
            <small>{tr('配置刚刚发生变化，请重新核对使用范围。')}</small>
            <button className="btn" type="button" onClick={() => reset(view.revision)}>
              {tr('已核对范围')}
            </button>
          </div>
        )}
      </section>
      {direct && !view.personal && (
        <small>{tr('直接发布会立即按以上范围生效。替换旧版时会停止使用旧版的咨询。')}</small>
      )}
      <div className="team-bar">
        <button className={direct ? 'btn' : 'btn primary'} disabled={invalid}>
          {tr('保存草稿')}
        </button>
        {direct && (
          <button
            type="button"
            className="btn primary"
            disabled={invalid}
            onClick={() => save({ ...fields, directRevision: view.revision })}
          >
            {tr('直接发布')}
          </button>
        )}
        <button type="button" className="btn" onClick={() => edit()}>
          {tr('取消')}
        </button>
      </div>
    </form>
  )
}
function Version({
  view,
  item,
  ver: v,
  save,
  direct,
}: {
  view: TeamView
  item: TeamView['assets'][number]
  ver: AssetRevision
  save: Save
  direct: boolean
}) {
  const { data } = useUI()
  const [comment, note] = useState('')
  const [confirm, ask] = useState('')
  const mine = v.author === data.me.id
  const review = view.rights.includes('review')
  const publish = view.rights.includes('publish')
  const current = item.active === v.version
  const needsReview = !current && item.needsReview.includes(v.version)
  const canDirect = direct && (needsReview || v.state === 'pending' || (v.state === 'draft' && mine))
  const operation = current ? 'withdraw' : v.state === 'published' ? 'rollback' : 'publish'
  const canRelease = canDirect || (!needsReview && ['approved', 'published'].includes(v.state))
  const act = (step: string) =>
    save({
      action: 'transition',
      step,
      version: v.version,
      asset: item.id,
      revision: item.revision,
      directRevision: canDirect && step === operation ? view.revision : undefined,
      comment: comment.trim() || undefined,
    })
  return (
    <section className="team-version stack">
      <strong>
        v{v.version} · {tr(assetState[v.state])}
        {item.active === v.version ? tr(' · 当前生效') : ''}
      </strong>
      <small>
        {tr('作者')} {v.author} · {new Date(v.submitted).toLocaleString(dateLocale())}{' '}
        {v.reviewer ? tr(' · 审核 ') + v.reviewer : ''}{' '}
        {v.publisher ? (v.direct ? tr(' · 直接发布 ') : tr(' · 发布 ')) + v.publisher : ''}
      </small>
      <small>
        {tr('范围 ·')}{' '}
        {[
          ...(v.private ? [view.personal ? tr('本人私聊') : tr('授权用户')] : []),
          groupAudience(view, item.kind, v, true),
        ]
          .filter(Boolean)
          .join(tr('、'))}
      </small>
      <pre>{v.content}</pre>
      {v.comment && (
        <p>
          {tr('审核意见 ·')} {v.comment}
        </p>
      )}
      {v.state === 'draft' && mine && !direct && view.rights.includes(item.kind) && (
        <button className="btn" onClick={() => act('submit')}>
          {tr('提交审核')}
        </button>
      )}
      {needsReview && !direct && (
        <small>{tr('此版本缺少有效的独立审核，需由其他人审核后才能启用。')}</small>
      )}
      {review &&
        !(canDirect && mine) &&
        (needsReview || ['pending', 'approved', 'draft'].includes(v.state)) && (
          <div className="team-bar">
            <input
              className="grow"
              placeholder={v.state === 'published' ? tr('审核意见') : tr('审核意见（退回必填）')}
              maxLength={400}
              value={comment}
              onChange={(e) => note(e.target.value)}
            />
            {(v.state === 'pending' || needsReview) && (
              <button className="btn" disabled={mine} onClick={() => act('approve')}>
                {mine ? tr('需他人审核') : tr('审核通过')}
              </button>
            )}
            {v.state !== 'published' && (
              <button className="btn" disabled={!comment.trim()} onClick={() => act('reject')}>
                {tr('退回')}
              </button>
            )}
          </div>
        )}
      {publish && canRelease && (current || !v.groupsExpired) && (
        <div className="team-bar">
          {confirm ? (
            <>
              <small>
                {view.personal
                  ? confirm === 'rollback'
                    ? tr('将恢复此版本的内容和使用范围。')
                    : tr('下线后，私聊和群聊都不再使用此条目。')
                  : tr('切换后使用旧版的咨询将隔离旧上下文，相关执行会停止。')}
              </small>
              <button className="btn primary" onClick={() => act(confirm)}>
                {tr('确认')}
                {actions[confirm]}
              </button>
              <button className="btn" onClick={() => ask('')}>
                {tr('取消')}
              </button>
            </>
          ) : canDirect && operation === 'publish' ? (
            <button className="btn primary" onClick={() => act('publish')}>
              {tr('直接发布')}
            </button>
          ) : (
            <button className="btn" onClick={() => ask(operation)}>
              {operation === 'rollback' ? tr('回滚到 v') + v.version : actions[operation]}
            </button>
          )}
        </div>
      )}
    </section>
  )
}
function Scope({ view: v, save }: { view: TeamView; save: Save }) {
  const [name, rename] = useState(v.name)
  const [context, change] = useState(v.context ?? 'standard')
  const [users, set] = useState(v.members.filter((u) => u.selected).map((u) => u.id))
  return (
    <>
      {v.rights.includes('configure') && (
        <section className="team-panel stack">
          <label>
            {tr('智能体名称')}
            <input value={name} onChange={(e) => rename(e.target.value)} />
          </label>
          <label>
            {tr('咨询上下文')}
            <select value={context} onChange={(e) => change(e.target.value as NonNullable<Bot['context']>)}>
              <option value="current">{tr('仅本轮')}</option>
              <option value="short">{tr('最近 5 条')}</option>
              <option value="standard">{tr('最近 14 条')}</option>
            </select>
          </label>
          <button className="btn" onClick={() => save({ action: 'configure', name, context })}>
            {tr('保存配置')}
          </button>
        </section>
      )}
      {v.rights.includes('members') && (
        <section className="team-panel stack">
          <strong>{tr('可分配的使用人')}</strong>
          {v.members.map((m) => (
            <label className="check" key={m.id}>
              <input
                type="checkbox"
                checked={users.includes(m.id)}
                onChange={() => set(toggleKey(users, m.id))}
              />
              {m.name}
            </label>
          ))}
          <button className="btn" onClick={() => save({ action: 'members', users })}>
            {tr('保存使用人')}
          </button>
        </section>
      )}
      {v.rights.includes('groups') &&
        v.groups.map((r) => (
          <form
            className="team-panel stack"
            key={r.chat}
            onSubmit={(e) => {
              e.preventDefault()
              const form = new FormData(e.currentTarget)
              void save({
                action: 'groups',
                chat: r.chat,
                activity: form.get('activity'),
                reply: form.get('reply'),
              })
            }}
          >
            <strong>
              {tr('群 ·')} {r.chat}
            </strong>
            <select name="activity" aria-label={tr('参与方式')} defaultValue={r.activity}>
              <option value="quiet">{tr('静默')}</option>
              <option value="mention">{tr('仅被提及')}</option>
              {!['quiet', 'mention'].includes(r.activity) && (
                <option value={r.activity} disabled>
                  {tr('保留原配置')}
                </option>
              )}
            </select>
            <select name="reply" aria-label={tr('回复方式')} defaultValue={r.reply}>
              {Object.entries(replyNames).map(([k, t]) => (
                <option key={k} value={k}>
                  {tr(t)}
                </option>
              ))}
            </select>
            <button className="btn">{tr('保存群规则')}</button>
          </form>
        ))}
    </>
  )
}
