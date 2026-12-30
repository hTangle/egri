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
  knowledge: '知识库',
  local: '本机 Skills',
  skill: '技能',
  audit: '审核与发布',
  manage: '管理范围',
}
const actions: Record<string, string> = {
  draft: '起草',
  submit: '提交',
  approve: '审核通过',
  reject: '退回',
  publish: '发布',
  directPublish: '管理员直接发布',
  directRollback: '管理员直接回滚',
  requireReview: '开启独立审核',
  allowDirect: '允许管理员直接发布和回滚',
  rollback: '切换版本',
  withdraw: '下线',
  configure: '更新基本配置',
  members: '更新使用人',
  groups: '更新群规则',
  setGroupDefault: '设置默认群范围',
  resetGroupDefault: '关闭默认群共享',
  grantLocal: '授权群聊使用本机技能',
  revokeLocal: '撤销本机技能群授权',
  excludeLocal: '更新本机技能排除群',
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
        if (!r.ok) throw Error(json.error || '读取失败')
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
      <Dialog title="团队资料" drawer={data.bots.some((b) => b.id === id && b.backend === 'personal')}>
        <div className="body">
          {!allowed ? (
            <PageState kind="locked" title="管理授权已变更" />
          ) : failed ? (
            <PageState
              kind="error"
              title="暂时无法读取资料"
              detail={failed}
              action={() => {
                error('')
                bump((v) => v + 1)
              }}
            />
          ) : (
            <PageState title="正在读取资料…" />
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
        notify('已保存')
        return true
      }
      return false
    } finally {
      wait(false)
    }
  }
  return (
    <Dialog
      title={view.name + (view.personal ? ' · 知识库与技能' : ' · 团队资料')}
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
                        ? '发布记录'
                        : t === 'skill' && view.localSkills
                          ? '文字技能'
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
                        <strong>发布和回滚需独立审核</strong>
                        <small>
                          {view.reviewRequired
                            ? '知识库和技能须由作者以外的人审核。单人使用可关闭。'
                            : '系统管理员可直接发布和回滚。其他成员仍需独立审核。'}
                        </small>
                      </div>
                      <Toggle
                        label="发布和回滚需独立审核"
                        on={view.reviewRequired}
                        change={(required) => void save({ action: 'policy', required })}
                      />
                    </section>
                  )}
                  {active === 'audit' ? (
                    !admin && <small>请核对内容和使用范围。作者不能通过自己的版本。</small>
                  ) : (
                    <small>
                      {active === 'skill'
                        ? '文字技能随每次问答提供，不会安装脚本或授予工具权限。'
                        : '支持导入 Markdown 和纯文本。发布后按问题在本地检索，引用附带版本和行号。'}
                    </small>
                  )}
                  <div className="team-bar">
                    <input
                      className="grow"
                      type="search"
                      placeholder="搜索条目名称"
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
                        {active === 'knowledge' ? '导入文档' : '新建技能'}
                      </button>
                    )}
                    <button className="btn" onClick={() => bump((n) => n + 1)}>
                      刷新
                    </button>
                  </div>
                  {!rows.length && (
                    <PageState
                      kind="empty"
                      title={filter ? '当前没有匹配的条目。' : '还没有条目'}
                      action={filter ? () => query('') : undefined}
                      label="清除筛选"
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
                            {item.kind === 'skill' ? '技能' : '文档'} ·{' '}
                            {item.active ? '生效 v' + item.active : '未上线'}
                          </small>{' '}
                          {view.personal && item.active && (
                            <small>{audience(view, item.kind, item.versions[item.active - 1])}</small>
                          )}
                          <Badge state={last.state === 'pending' ? 'warn' : 'gray'}>
                            v{last.version} {assetState[last.state]}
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
                                  修订内容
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
                      <summary>最近操作记录</summary>
                      {view.events.map((e, i) => (
                        <p key={i}>
                          <small>
                            {new Date(e.time).toLocaleString()} · {e.actor}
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
  return [v.private && '本人私聊', groupAudience(view, kind, v)].filter(Boolean).join(' · ') || '无可用范围'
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
        {doc ? '文档名称' : '技能名称'}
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
            <FileUp size={16} /> 导入 UTF-8 文档
          </span>
          <input
            type="file"
            accept=".md,.txt,.markdown"
            onChange={async (e) => {
              const file = e.target.files?.[0]
              if (!file) return
              if (file.size > 800000 || !/[.](txt|md|markdown)$/i.test(file.name))
                return notify('请选择不超过 800 KB 的 Markdown 或文本文件')
              try {
                const content = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
                if (content.length > max || content.includes('\0'))
                  return notify('文档格式或长度不符合要求')
                edit({ ...d, name: d.name || file.name, content })
              } catch {
                notify('请检查文件编码并使用 UTF-8')
              }
            }}
          />
        </label>
      )}
      <label>
        {doc ? '文档内容' : '技能说明'}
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
          ? '请移除凭据和不应公开的内容。'
          : '只提交允许团队审核的内容，请移除个人信息和凭据。'}
        {d.content.length} / {max}
      </small>
      <section className="team-panel stack">
        <strong>发布后的使用范围</strong>
        <label className="check">
          <input type="checkbox" checked={d.private} onChange={() => edit({ ...d, private: !d.private })} />
          {view.personal ? '本人私聊（工作台与飞书）' : '获授权的咨询用户（工作台与私聊）'}
        </label>
        <AssetGroupPicker
          view={view}
          value={d}
          input={chat}
          typeId={setChat}
          change={(g) => edit({ ...d, ...g })}
        />
        {!hasAudience && <small>至少选择一个可用范围。</small>}
        {stale && (
          <div className="team-bar">
            <small>配置刚刚发生变化，请重新核对使用范围。</small>
            <button className="btn" type="button" onClick={() => reset(view.revision)}>
              已核对范围
            </button>
          </div>
        )}
      </section>
      {direct && !view.personal && (
        <small>直接发布会立即按以上范围生效。替换旧版时会停止使用旧版的咨询。</small>
      )}
      <div className="team-bar">
        <button className={direct ? 'btn' : 'btn primary'} disabled={invalid}>
          保存草稿
        </button>
        {direct && (
          <button
            type="button"
            className="btn primary"
            disabled={invalid}
            onClick={() => save({ ...fields, directRevision: view.revision })}
          >
            直接发布
          </button>
        )}
        <button type="button" className="btn" onClick={() => edit()}>
          取消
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
        v{v.version} · {assetState[v.state]}
        {item.active === v.version ? ' · 当前生效' : ''}
      </strong>
      <small>
        作者 {v.author} · {new Date(v.submitted).toLocaleString()}{' '}
        {v.reviewer ? ' · 审核 ' + v.reviewer : ''}{' '}
        {v.publisher ? (v.direct ? ' · 直接发布 ' : ' · 发布 ') + v.publisher : ''}
      </small>
      <small>
        范围 ·{' '}
        {[
          ...(v.private ? [view.personal ? '本人私聊' : '授权用户'] : []),
          groupAudience(view, item.kind, v, true),
        ]
          .filter(Boolean)
          .join('、')}
      </small>
      <pre>{v.content}</pre>
      {v.comment && <p>审核意见 · {v.comment}</p>}
      {v.state === 'draft' && mine && !direct && view.rights.includes(item.kind) && (
        <button className="btn" onClick={() => act('submit')}>
          提交审核
        </button>
      )}
      {needsReview && !direct && <small>此版本缺少有效的独立审核，需由其他人审核后才能启用。</small>}
      {review &&
        !(canDirect && mine) &&
        (needsReview || ['pending', 'approved', 'draft'].includes(v.state)) && (
          <div className="team-bar">
            <input
              className="grow"
              placeholder={v.state === 'published' ? '审核意见' : '审核意见（退回必填）'}
              maxLength={400}
              value={comment}
              onChange={(e) => note(e.target.value)}
            />
            {(v.state === 'pending' || needsReview) && (
              <button className="btn" disabled={mine} onClick={() => act('approve')}>
                {mine ? '需他人审核' : '审核通过'}
              </button>
            )}
            {v.state !== 'published' && (
              <button className="btn" disabled={!comment.trim()} onClick={() => act('reject')}>
                退回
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
                    ? '将恢复此版本的内容和使用范围。'
                    : '下线后，私聊和群聊都不再使用此条目。'
                  : '切换后使用旧版的咨询将隔离旧上下文，相关执行会停止。'}
              </small>
              <button className="btn primary" onClick={() => act(confirm)}>
                确认{actions[confirm]}
              </button>
              <button className="btn" onClick={() => ask('')}>
                取消
              </button>
            </>
          ) : canDirect && operation === 'publish' ? (
            <button className="btn primary" onClick={() => act('publish')}>
              直接发布
            </button>
          ) : (
            <button className="btn" onClick={() => ask(operation)}>
              {operation === 'rollback' ? '回滚到 v' + v.version : actions[operation]}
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
            智能体名称
            <input value={name} onChange={(e) => rename(e.target.value)} />
          </label>
          <label>
            咨询上下文
            <select value={context} onChange={(e) => change(e.target.value as NonNullable<Bot['context']>)}>
              <option value="current">仅本轮</option>
              <option value="short">最近 5 条</option>
              <option value="standard">最近 14 条</option>
            </select>
          </label>
          <button className="btn" onClick={() => save({ action: 'configure', name, context })}>
            保存配置
          </button>
        </section>
      )}
      {v.rights.includes('members') && (
        <section className="team-panel stack">
          <strong>可分配的使用人</strong>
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
            保存使用人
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
            <strong>群 · {r.chat}</strong>
            <select name="activity" aria-label="参与方式" defaultValue={r.activity}>
              <option value="quiet">静默</option>
              <option value="mention">仅被提及</option>
              {!['quiet', 'mention'].includes(r.activity) && (
                <option value={r.activity} disabled>
                  保留原配置
                </option>
              )}
            </select>
            <select name="reply" aria-label="回复方式" defaultValue={r.reply}>
              {Object.entries(replyNames).map(([k, t]) => (
                <option key={k} value={k}>
                  {t}
                </option>
              ))}
            </select>
            <button className="btn">保存群规则</button>
          </form>
        ))}
    </>
  )
}
