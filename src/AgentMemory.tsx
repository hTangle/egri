import { dateLocale, tr } from './i18n.ts'
import { useEffect, useState, useRef } from 'react'
import { Brain, LockKeyhole, Pencil, Trash2 } from 'lucide-react'
import {
  memoryKinds,
  memoryPageSize,
  type MemoryPage,
  type Bot,
  type AgentMemory,
  type MemoryKind,
  type MemoryTrace,
  type TurnUsage,
} from '../shared.ts'
import { Dialog, useUI } from './ui.tsx'
import { MemoryOptions, RelationFields } from './MemoryOptions.tsx'
import { MemoryReviews } from './MemoryReviews.tsx'
import './agent-memory.css'

export function PersonaFields({ bot, change }: { bot: Bot; change: (b: Bot) => void }) {
  const { data } = useUI()
  const mode = bot.privateMemory ?? (bot.backend === 'personal' ? 'auto' : 'manual')
  return (
    <>
      <label>
        {tr('私聊人格')}
        <textarea
          rows={3}
          maxLength={1600}
          value={bot.persona?.private ?? ''}
          placeholder={tr('你是我的研发搭档。称呼我为小林，先给结论，有疑问就直说。')}
          onChange={(e) => change({ ...bot, persona: { ...bot.persona, private: e.target.value } })}
        />
      </label>
      <label>
        {tr('群聊人格')}
        <textarea
          rows={3}
          maxLength={1600}
          value={bot.persona?.group ?? ''}
          placeholder={tr('你是团队协作助手。用简短、友好的语气区分已决定和待确认的事项。')}
          onChange={(e) => change({ ...bot, persona: { ...bot.persona, group: e.target.value } })}
        />
      </label>
      <small>
        {tr('人格只影响回答风格。群聊看不到私聊人格和个人记忆。请勿填写凭据。')}
        {bot.backend !== 'personal' &&
          tr('团队基础提示词由群聊与私聊共用。已发布的知识和技能按审核时的使用范围提供。')}
      </small>
      <label>
        {tr('私聊长期记忆')}
        <select
          value={mode}
          onChange={(e) => change({ ...bot, privateMemory: e.target.value as Bot['privateMemory'] })}
        >
          <option value="auto">{tr('由当前模型整理、更新和遗忘')}</option>
          <option value="manual">{tr('仅手动添加或明确要求记住')}</option>
          <option value="off">{tr('暂停记录和召回')}</option>
        </select>
      </label>
      <small>
        {mode === 'off'
          ? tr('暂停期间保留已有条目，随时可在「我的记忆」中管理。')
          : tr(
              '按账号和智能体独立保存。普通私聊先在本地检索，最多向当前模型提供 6 条相关记忆，一次完成答复和记忆判断。切换模型后仍可使用。',
            )}
        {mode === 'auto' &&
          tr(
            '对话时可以合并重复记忆、更新旧值、移除已失效的自动记录。同时更正多条时，在「我的记忆」逐条确认。有分歧时先询问。没有新消息时不调用模型。',
          )}
        {mode !== 'off' && tr('可说“请记住我偏好先给结论”或“忘掉我的回答格式偏好”。')}
      </small>
      {data.me.id === 'admin' && data.me.role === 'admin' && !data.demo && (
        <div className="memory-tip">
          <strong>
            <LockKeyhole size={14} />
            {tr('管理员私密查询')}
          </strong>
          {tr(
            '在未关联平台的普通工作台会话或已绑定的本人飞书私聊中，输入 !activity 可直接查看近 24 小时的活动，不调用模型。',
          )}
          {bot.backend === 'personal' &&
            tr('也可以问“我离开后你都在忙些什么？”助手只判断意图，活动概况不发给模型。')}
        </div>
      )}
    </>
  )
}

function useMemories(
  bot: string,
  params: { query: string; page: number } | { ids: string[] },
  active = true,
) {
  const { data } = useUI()
  const body = JSON.stringify({ bot, ...params })
  const key = data.me.id + ':' + body
  const [result, setResult] = useState<{ key: string; page: MemoryPage }>()
  const [failed, fail] = useState(false)
  const [retry, reload] = useState(0)
  useEffect(() => {
    if (!active) return
    const c = new AbortController()
    fail(false)
    fetch('/api/private-memories', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: c.signal,
      cache: 'no-store',
    })
      .then((res) => {
        if (!res.ok) throw Error()
        return res.json()
      })
      .then((page: MemoryPage) => {
        if (!c.signal.aborted) setResult({ key, page })
      })
      .catch(() => {
        if (!c.signal.aborted) {
          setResult(undefined)
          fail(true)
        }
      })
    return () => c.abort()
  }, [body, key, active, data.revision, retry])
  return { ...(result?.key === key ? result.page : undefined), failed, reload: () => reload((x) => x + 1) }
}

const memoryNotices: Partial<Record<NonNullable<MemoryTrace['state']>, string>> = {
  get review() {
    return tr('已提出更正建议')
  },
  get updated() {
    return tr('已更新记忆')
  },
  get forgotten() {
    return tr('已遗忘 1 条记忆')
  },
  get conflict() {
    return tr('记忆待确认')
  },
  get unavailable() {
    return tr('本轮记忆不可用')
  },
  get stale() {
    return tr('记忆已变更，未覆盖')
  },
}

export function MemoryUsage({ bot, trace }: { bot: string; trace: MemoryTrace }) {
  const [expanded, toggle] = useState(false)
  const ids = trace.used.map((r) => r.id)
  if (trace.saved) ids.push(trace.saved)
  const { items, failed, reload } = useMemories(bot, { ids }, expanded)
  const { data, open } = useUI()
  const b = data.bots.find((x) => x.id === bot)
  const state = trace.state
  const notice = trace.merged
    ? tr('已合并 ') + trace.merged + tr(' 条记忆')
    : trace.retired
      ? tr('已移除失效记忆')
      : ((state && memoryNotices[state]) ??
        (trace.saved ? tr('已记住') : trace.skipped ? tr('未保存记忆') : ''))
  const recall = trace.retrieval
  if (!notice && !trace.used.length && !recall) return null
  return (
    <div className="memory-usage">
      <button className="link" aria-expanded={expanded} onClick={() => toggle(!expanded)}>
        <Brain size={14} />
        {[
          notice,
          trace.used.length
            ? tr('参考了 ') + trace.used.length + tr(' 条记忆')
            : !notice && recall
              ? (recall.mode === 'semantic'
                  ? tr('本地检索')
                  : recall.mode === 'partial'
                    ? tr('索引构建中')
                    : tr('关键词检索')) +
                ' · ' +
                recall.selected +
                tr(' 条候选')
              : '',
        ]
          .filter(Boolean)
          .join(' · ')}
      </button>
      {expanded && (
        <div className="memory-tip">
          {recall && (
            <span>
              {
                {
                  semantic: tr('本地语义检索'),
                  partial: tr('本地索引构建中，部分按关键词检索'),
                  keyword: tr('向量模型不可用，已用本地关键词检索'),
                }[recall.mode]
              }
              {' · ' + recall.total + tr(' 条记忆中选出 ') + recall.selected + tr(' 条提供给模型')}
            </span>
          )}
          {trace.skipped && state !== 'unavailable' && (
            <span>{tr('未保存，请检查记忆策略、敏感内容或长度。')}</span>
          )}
          {state === 'unavailable' && <span>{tr('本轮未完成记忆整理，原有条目未改变。')}</span>}
          {state === 'forgotten' && <span>{tr('已停止引用这条记忆，原始聊天记录仍保留。')}</span>}
          {state === 'conflict' && <span>{tr('有歧义的内容未写入，说明最终决定后再试。')}</span>}
          {failed ? (
            <button className="link" onClick={reload}>
              {tr('重新加载')}
            </button>
          ) : !items ? (
            tr('正在读取…')
          ) : (
            [
              ...(trace.saved ? [{ id: trace.saved, updated: trace.savedVersion ?? 0 }] : []),
              ...trace.used,
            ].map((ref) => {
              const item = items.find((x) => x.id === ref.id && (!ref.updated || x.updated === ref.updated))
              return (
                <div key={ref.id}>
                  {ref.id === trace.saved ? tr('保存') : tr('参考')} · {item?.text ?? tr('已变更或删除')}
                </div>
              )
            })
          )}
          {b && (
            <button className="link" onClick={() => open({ type: 'memories', bot: b })}>
              {tr('管理我的记忆')}
            </button>
          )}
        </div>
      )}
    </div>
  )
}

export function MemoryDialog({ bot }: { bot: Bot }) {
  const { act } = useUI()
  const [filter, search] = useState('')
  const [page, show] = useState(0)
  const {
    items: rows,
    total,
    undo,
    reviews,
    reviewCount,
    failed,
    reload,
  } = useMemories(bot.id, { page, query: filter.trim() })
  const field = useRef<HTMLInputElement>(null)
  const [text, write] = useState('')
  const [kind, choose] = useState<MemoryKind>('preference')
  const [localOnly, limit] = useState(false)
  const [editing, edit] = useState<AgentMemory>()
  const [confirm, ask] = useState('')
  const [busy, working] = useState(false)
  async function resolve(id: string, accept: boolean) {
    if (busy || editing) return
    working(true)
    try {
      await act('private-memory', { bot: bot.id, action: 'review', review: id, accept })
    } finally {
      working(false)
      reload()
    }
  }
  async function revert() {
    if (!undo || busy) return
    working(true)
    const result = await act('private-memory', { bot: bot.id, action: 'undo', version: undo.version })
    working(false)
    if (result) {
      reset()
      show(0)
      search('')
    }
    reload()
  }
  function reset() {
    edit(undefined)
    limit(kind === 'relation')
    write('')
    ask('')
  }
  async function save(remove?: AgentMemory) {
    if (busy) return
    const row = remove ?? editing
    working(true)
    const result = await act('private-memory', {
      bot: bot.id,
      id: row?.id,
      updated: row?.updated,
      action: remove ? 'delete' : editing ? 'edit' : 'add',
      ...(!remove && {
        text:
          kind === 'relation'
            ? text
                .split('｜')
                .map((s) => s.trim())
                .join('｜')
            : text,
        kind,
      }),
      ...(!row && { localOnly }),
    })
    working(false)
    if (result) {
      reset()
      show(0)
      search('')
    }
    reload()
  }
  return (
    <Dialog title={tr('我的记忆')}>
      <div className="body stack memory-body">
        <div className="between">
          <strong>{bot.name}</strong>
          <small>
            {total === undefined
              ? tr('加载中…')
              : (filter.trim() ? tr('找到 ') : tr('共 ')) + total.toLocaleString(dateLocale()) + tr(' 条')}
          </small>
        </div>
        <p className="muted">
          {tr(
            '「本人私聊」供你在网页和飞书普通私聊中使用。「仅本地」只在这里管理，不参与模型召回。修改范围后从新上下文继续，已发送的消息仍会保留。',
          )}
          {bot.privateMemory === 'off' && tr('当前已暂停记录与召回。')}
        </p>
        {reviews && reviews.length > 0 && (
          <MemoryReviews
            items={reviews}
            total={reviewCount ?? reviews.length}
            paused={bot.privateMemory === 'off'}
            disabled={busy || !!editing}
            resolve={resolve}
          />
        )}
        {undo && (
          <div className="memory-tip">
            <div className="between">
              <strong>
                {
                  {
                    merged: tr('自动合并了 ') + undo.count + tr(' 条记忆'),
                    updated: tr('自动更新了 1 条记忆'),
                    retired: tr('已移除 1 条失效记忆'),
                  }[undo.action]
                }
              </strong>
              <button className="link" disabled={busy} onClick={revert}>
                {tr('撤销整理')}
              </button>
            </div>
            <small>{tr('下次记忆变更或服务重启前可撤销。')}</small>
          </div>
        )}
        <form
          className="group"
          onSubmit={(e) => {
            e.preventDefault()
            void save()
          }}
        >
          {kind === 'relation' ? (
            <RelationFields text={text} write={write} field={field} />
          ) : (
            <label>
              {tr('记忆内容')}
              <input
                ref={field}
                maxLength={360}
                required
                value={text}
                onChange={(e) => write(e.target.value)}
                placeholder={tr('例如，技术方案先给结论，再列出风险')}
              />
            </label>
          )}
          {!editing && (
            <label className="check">
              <input type="checkbox" checked={localOnly} onChange={(e) => limit(e.target.checked)} />
              {tr('仅本地保存，不供模型使用')}
            </label>
          )}
          {editing?.skill && <small>{tr('保存修改会移除关联的私聊技能。')}</small>}
          <div className="between">
            <select
              aria-label={tr('记忆分类')}
              value={kind}
              onChange={(e) => {
                const next = e.target.value as MemoryKind
                if (kind === 'relation' || next === 'relation') write('')
                if (next === 'relation') limit(true)
                choose(next)
              }}
            >
              {Object.entries(memoryKinds).map(([key, name]) => (
                <option key={key} value={key}>
                  {tr(name)}
                </option>
              ))}
            </select>
            {editing && (
              <button className="btn" type="button" onClick={reset}>
                {tr('取消')}
              </button>
            )}
            <button className="btn primary" disabled={!text.trim() || busy}>
              {editing ? tr('保存修改') : tr('添加记忆')}
            </button>
          </div>
        </form>
        <input
          type="search"
          aria-label={tr('搜索记忆')}
          maxLength={400}
          placeholder={tr('搜索内容或分类')}
          value={filter}
          onChange={(e) => {
            search(e.target.value)
            show(0)
          }}
        />
        {failed ? (
          <button className="link" onClick={reload}>
            {tr('读取失败，重试')}
          </button>
        ) : !rows ? (
          tr('正在读取…')
        ) : !rows.length ? (
          <small>{filter ? tr('没有匹配的记忆') : tr('暂无记忆。在这里添加，或在私聊中说“请记住…”')}</small>
        ) : null}
        {rows?.map((item) => (
          <div className="memory-row" key={item.id}>
            <div className="between">
              <small>
                {tr(memoryKinds[item.kind])} ·{' '}
                {{ auto: tr('自动整理'), explicit: tr('主动要求'), manual: tr('手动维护') }[item.source]} ·{' '}
                {new Date(item.updated).toLocaleDateString(dateLocale())}
              </small>
              <div className="memory-tools">
                {confirm === item.id ? (
                  <>
                    <button className="link" onClick={() => ask('')}>
                      {tr('取消')}
                    </button>
                    <button className="link danger" disabled={busy} onClick={() => save(item)}>
                      {tr('确认删除')}
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      className="icon"
                      title={tr('编辑记忆')}
                      onClick={() => {
                        ask('')
                        edit(item)
                        write(item.text)
                        choose(item.kind)
                        field.current?.focus()
                      }}
                    >
                      <Pencil size={15} />
                    </button>
                    <button className="icon" title={tr('删除记忆')} onClick={() => ask(item.id)}>
                      <Trash2 size={15} />
                    </button>
                  </>
                )}
              </div>
            </div>
            <p>{item.kind === 'relation' ? item.text.split('｜').join(' → ') : item.text}</p>
            <MemoryOptions
              key={item.updated}
              item={item}
              bot={bot.id}
              paused={bot.privateMemory === 'off'}
              disabled={busy || !!editing || !!confirm}
              reload={reload}
            />
          </div>
        ))}
        {total !== undefined && (page > 0 || total > memoryPageSize) && (
          <div className="between">
            <button className="link" disabled={!page} onClick={() => show(page - 1)}>
              {tr('上一页')}
            </button>
            <small>
              {tr('第')} {page + 1} {tr('页 · 共')} {Math.max(1, Math.ceil(total / memoryPageSize))}{' '}
              {tr('页')}
            </small>
            <button
              className="link"
              disabled={(page + 1) * memoryPageSize >= total}
              onClick={() => show(page + 1)}
            >
              {tr('下一页')}
            </button>
          </div>
        )}
      </div>
    </Dialog>
  )
}

export function AssistantUsage({ answer, selection }: { answer?: TurnUsage; selection?: TurnUsage }) {
  const parts = [selection, answer].filter((x): x is TurnUsage => x !== undefined)
  if (!parts.length) return null
  const total = (field: 'input' | 'output' | 'cacheRead' | 'cacheWrite') =>
    parts.every((p) => p[field] !== undefined) ? parts.reduce((n, p) => n + p[field]!, 0) : undefined
  const input = total('input'),
    output = total('output'),
    read = total('cacheRead'),
    write = total('cacheWrite')
  if (input === undefined && output === undefined) return null
  const rate = input && read !== undefined && read <= input ? Math.round((100 * read) / input) : undefined
  const fmt = (n?: number) => n?.toLocaleString(dateLocale()) ?? tr('未上报')
  return (
    <details className="assistant-usage">
      <summary>
        {tr('输入')} {fmt(input)} {tr('· 输出')} {fmt(output)}
        {rate !== undefined && tr(' · 缓存命中 ') + rate + '%'}
      </summary>
      <div>
        {tr('缓存读取')} {fmt(read)} {tr('· 缓存写入')} {fmt(write)}
        {tr('（计入输入 Token）')}
      </div>
      {selection && (
        <div>
          {tr('单独整理记忆 · 输入')} {fmt(selection.input)} {tr('· 输出')} {fmt(selection.output)}
        </div>
      )}
      {selection && answer && (
        <div>
          {tr('生成答复 · 输入')} {fmt(answer.input)} {tr('· 输出')} {fmt(answer.output)}
        </div>
      )}
    </details>
  )
}
