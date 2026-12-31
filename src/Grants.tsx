import { dateLocale, tr } from './i18n.ts'
import { botRights, roles, remoteRights, type BotGrant, type Member } from '../shared.ts'
import { usePanel } from './Operations.tsx'
import { useUI } from './ui.tsx'
import './team.css'

export function toggleKey<T>(list: T[], item: T) {
  return list.includes(item) ? list.filter((k) => k !== item) : [...list, item]
}
type AccountEvent = {
  actor: string
  action: string
  member: string
  name: string
  time: number
  role: Member['role']
  current: string
  previous?: string
}
function describe(json: string) {
  const [role, enabled, bots, projects, remote] = JSON.parse(json) as [
    Member['role'],
    boolean,
    Member['botGrants'],
    Member['projectGrants'],
    Member['remoteRights'],
  ]
  return [
    tr(roles[role]),
    enabled ? tr('已启用') : tr('已停用'),
    ...(bots ?? []).map(
      (g) =>
        g.bot +
        ' · ' +
        g.rights.map((r) => tr(botRights[r])).join(tr('、')) +
        tr(' · 成员 ') +
        (g.members.join(tr('、')) || tr('无')) +
        tr(' · 群 ') +
        (g.groups.join(tr('、')) || tr('无')),
    ),
    ...(projects ?? []).map(
      (g) =>
        g.project +
        ' · ' +
        (g.write ? tr('编辑') : g.run ? tr('只读执行') : tr('查看')) +
        ' · ' +
        (g.models.join(tr('、')) || tr('执行端模型')),
    ),
    ...(remote ?? []).map((r) => tr(remoteRights[r])),
  ].join(' / ')
}
export function AccessHistory() {
  const { info, error, reload } = usePanel<{ items: AccountEvent[] }>('access-history')
  return (
    <>
      <button className="link" onClick={reload}>
        {error || tr('刷新最近 50 条')}
      </button>
      {info?.items.map((e, i) => (
        <details key={i} className="team-panel">
          <summary>
            {tr(e.action)} · {e.name} · {new Date(e.time).toLocaleString(dateLocale())}
          </summary>
          <small>
            {tr('操作人')} {e.actor} {tr('· 账号')} {e.member}
          </small>
          {e.previous && (
            <p>
              {tr('变更前 ·')} {describe(e.previous)}
            </p>
          )}
          <p>
            {tr('变更后 ·')} {describe(e.current)}
          </p>
        </details>
      ))}
    </>
  )
}
export function Grants({ value: m, change }: { value: Member; change: (v: Member) => void }) {
  const { data } = useUI()
  if (m.role === 'dev') {
    const all = m.projectGrants ?? []
    const projects = [...new Set([...data.projects.map((p) => p.name), ...all.map((g) => g.project)])]
    return (
      <section className="team-panel stack">
        <strong>{tr('开发资源')}</strong>
        <small>{tr('本机原生会话、终端、MCP 和本机审批仅限所有者。开发者可使用单独分配的执行端。')}</small>
        {projects.length === 0 && <small>{tr('当前没有可分配的轻量执行端项目。')}</small>}
        {projects.map((project) => {
          const g = all.find((x) => x.project === project)
          const put = (next?: typeof g) =>
            change({
              ...m,
              projectGrants: [...all.filter((x) => x.project !== project), ...(next ? [next] : [])],
            })
          return (
            <div key={project} className="stack">
              <label className="check">
                <input
                  type="checkbox"
                  checked={!!g}
                  onChange={() => put(g ? undefined : { project, run: false, write: false, models: [] })}
                />
                {project} {tr('· 查看自己的会话')}
              </label>
              {g && (
                <>
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={g.run}
                      onChange={() => put({ ...g, run: !g.run, write: false })}
                    />
                    {tr('允许只读任务')}
                  </label>
                  <label className="check">
                    <input
                      type="checkbox"
                      disabled={!g.run}
                      checked={g.write}
                      onChange={() => put({ ...g, write: !g.write })}
                    />
                    {tr('允许编辑任务')}
                  </label>
                  <label>
                    {tr('允许的模型 ID（每行一个，留空沿用执行端）')}
                    <textarea
                      defaultValue={g.models.join('\n')}
                      onChange={(e) =>
                        put({
                          ...g,
                          models: e.target.value
                            .split('\n')
                            .map((v) => v.trim())
                            .filter(Boolean),
                        })
                      }
                    />
                  </label>
                </>
              )}
            </div>
          )
        })}
        <details>
          <summary>{tr('个人远端连接的额外操作')}</summary>
          <small>{tr('仅对服务器为该账号单独配置的连接生效。发送任务沿用该远程会话的执行权限。')}</small>
          <div className="team-grid">
            {(Object.keys(remoteRights) as (keyof typeof remoteRights)[]).map((k) => (
              <label key={k} className="check">
                <input
                  type="checkbox"
                  checked={!!m.remoteRights?.includes(k)}
                  onChange={() => change({ ...m, remoteRights: toggleKey(m.remoteRights ?? [], k) })}
                />
                {tr(remoteRights[k])}
              </label>
            ))}
          </div>
        </details>
      </section>
    )
  }
  if (m.role !== 'botAdmin') return null
  const bots = data.bots.filter((b) => b.backend !== 'personal')
  return (
    <section className="team-panel stack">
      <strong>{tr('管理范围')}</strong>
      <small>
        {tr('只对勾选的智能体生效。管理权限不包含咨询、他人对话、个人助手或开发环境。审核人须与作者不同。')}
      </small>
      {!bots.length && <small>{tr('先在智能体页面新建团队智能体。')}</small>}
      {bots.map((b) => {
        const all = m.botGrants ?? []
        const g =
          all.find((a) => a.bot === b.id) ??
          ({ bot: b.id, rights: [], groups: [], members: [] } as BotGrant)
        const update = (p: Partial<BotGrant>) => {
          const next = { ...g, ...p }
          change({
            ...m,
            botGrants: [...all.filter((a) => a.bot !== b.id), ...(next.rights.length ? [next] : [])],
          })
        }
        return (
          <details key={b.id} open={!!g.rights.length}>
            <summary>
              {b.name} · {g.rights.length} {tr('项权限')}
            </summary>
            <div className="team-grid">
              {(Object.keys(botRights) as (keyof typeof botRights)[]).map((k) => (
                <label className="check" key={k}>
                  <input
                    type="checkbox"
                    checked={g.rights.includes(k)}
                    onChange={() => update({ rights: toggleKey(g.rights, k) })}
                  />
                  {tr(botRights[k])}
                </label>
              ))}
            </div>
            {g.rights.includes('members') && (
              <>
                <small>{tr('可分配的普通成员')}</small>
                {data.members
                  .filter((u) => u.role === 'member' && u.enabled && u.id !== m.id)
                  .map((u) => (
                    <label className="check" key={u.id}>
                      <input
                        type="checkbox"
                        checked={g.members.includes(u.id)}
                        onChange={() => update({ members: toggleKey(g.members, u.id) })}
                      />
                      {u.name}
                    </label>
                  ))}
              </>
            )}
            {!!b.rules.length && !!g.rights.length && (
              <>
                <small>{tr('可管理或发布资料的群')}</small>
                {b.rules.map((r) => (
                  <label className="check" key={r.chat}>
                    <input
                      type="checkbox"
                      checked={g.groups.includes(r.chat)}
                      onChange={() => update({ groups: toggleKey(g.groups, r.chat) })}
                    />
                    {r.chat}
                  </label>
                ))}
              </>
            )}
          </details>
        )
      })}
    </section>
  )
}
