import { sessionTitle } from './sessions.ts'
import { tr } from './i18n.ts'
import { useEffect, useRef, useState } from 'react'
import {
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  PenLine,
  RotateCcw,
  ShieldCheck,
  SlidersHorizontal,
} from 'lucide-react'
import {
  agents,
  defaults,
  effortNames,
  fallback,
  levels,
  modeName,
  modelName,
  modelPattern,
} from '../shared.ts'
import type { Agent, Catalog, Effort, Session, SessionSettings } from '../shared.ts'
import { ModelMenu } from './ModelOptions.tsx'
import { ModelPicker } from './ModelPicker.tsx'
import { rememberLaunch } from './launch-preferences.ts'
import { Dialog, Logo, useUI } from './ui.tsx'

const modeOptions = ['edit', 'review'] as const
const tips: Record<Effort, string> = {
  get default() {
    return tr('由 CLI 和模型决定')
  },
  get none() {
    return tr('不启用推理')
  },
  get minimal() {
    return tr('适合简单指令')
  },
  get low() {
    return tr('小改动，优先速度')
  },
  get medium() {
    return tr('兼顾速度和推理深度')
  },
  get high() {
    return tr('复杂调试、多文件修改')
  },
  get xhigh() {
    return tr('更深入地分析复杂任务')
  },
  get max() {
    return tr('适合高难度问题')
  },
  get ultra() {
    return tr('耗时和用量可能显著增加')
  },
}
function modeTip(agent: Agent, mode: SessionSettings['mode']) {
  if (mode === 'review')
    return agent === 'codex' ? tr('在只读沙箱中分析代码') : tr('使用 Claude Code 计划模式')
  return agent === 'codex' ? tr('允许修改工作区文件') : tr('自动接受 Claude Code 的文件编辑')
}
function effortOptions(catalog: Catalog, agent: Agent, model: string): Effort[] {
  return ['default', ...levels(catalog, agent, model)]
}
function modelPatch(catalog: Catalog, agent: Agent, previous: SessionSettings, model: string) {
  const supported = effortOptions(catalog, agent, model)
  return { model, effort: supported.includes(previous.effort) ? previous.effort : ('default' as const) }
}
type FieldProps = {
  custom?: boolean
  agent: Agent
  value: SessionSettings
  change: (value: SessionSettings) => void
}
export function SettingFields({ agent, value, change, custom: initialManual }: FieldProps) {
  const { data } = useUI()
  const choices = data.models[agent] ?? fallback[agent]
  const [custom, setCustom] = useState(!!initialManual)
  const [expanded, expand] = useState(!!value.instructions)
  const manual = custom || (!!value.model && !choices.some((m) => m.id === value.model))
  const efforts = effortOptions(data.models, agent, value.model)
  function changeModel(model: string) {
    change({ ...value, ...modelPatch(data.models, agent, value, model) })
  }
  return (
    <div className="setting-fields">
      <ModelPicker
        key={agent}
        catalog={{ models: choices }}
        selected={value.model}
        locked={false}
        defaultLabel={tr('跟随 ') + agents[agent] + tr(' 默认模型')}
        source={agents[agent]}
        select={(id) => {
          setCustom(false)
          changeModel(id)
        }}
        action={
          <button
            type="button"
            className="link"
            onClick={() => {
              setCustom(!manual)
              changeModel('')
            }}
          >
            {manual ? tr('使用默认模型') : tr('自定义模型 ID')}
          </button>
        }
      />
      {manual && (
        <label>
          {tr('自定义模型 ID')}
          <input
            required
            autoFocus
            aria-label={tr('自定义模型 ID')}
            value={value.model}
            maxLength={124}
            spellCheck={false}
            placeholder={tr('输入执行端支持的模型 ID')}
            onChange={(e) => changeModel(e.target.value.trim())}
          />
          {value.model && !modelPattern.test(value.model) && (
            <small className="invalid">{tr('请检查模型 ID，不能包含空格或命令参数。')}</small>
          )}
        </label>
      )}
      <div className="setting-field">
        <span>{tr('思考强度')}</span>
        <div className="level-grid" role="group" aria-label={tr('思考强度')}>
          {efforts.map((e) => (
            <button
              type="button"
              key={e}
              aria-pressed={value.effort === e}
              onClick={() => change({ ...value, effort: e })}
              title={e + ' · ' + tips[e]}
            >
              {tr(effortNames[e])}
            </button>
          ))}
        </div>
        <small>
          {efforts.length === 1 ? tr('该模型或 CLI 暂不支持调整思考强度。') : tips[value.effort]}
        </small>
      </div>
      <div className="setting-field">
        <span>{tr('工作模式')}</span>
        <div className="level-grid" role="group" aria-label={tr('工作模式')}>
          {modeOptions.map((m) => (
            <button
              type="button"
              key={m}
              aria-pressed={value.mode === m}
              onClick={() => change({ ...value, mode: m })}
            >
              {tr(modeName(agent, m))}
            </button>
          ))}
        </div>
        <small>{modeTip(agent, value.mode)}</small>
      </div>
      <button
        className="instruction-label"
        type="button"
        aria-expanded={expanded}
        onClick={() => expand(!expanded)}
      >
        {expanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
        {tr('会话指令')} <small>{value.instructions ? tr('已设置') : tr('可选')}</small>
      </button>
      {expanded && (
        <label>
          <textarea
            aria-label={tr('会话指令')}
            maxLength={4000}
            rows={3}
            placeholder={tr('例如，使用中文回复，每次修改后运行测试。')}
            value={value.instructions}
            onChange={(e) => change({ ...value, instructions: e.target.value })}
          />
          <small>{tr('每次发送时附加到此会话的请求中。请勿填写密钥。')}</small>
        </label>
      )}
    </div>
  )
}
export function SettingsDialog({ session: s, custom }: { session: Session; custom?: boolean }) {
  const { data, open, act, notify } = useUI()
  const [initial] = useState(s.settings ?? defaults)
  const [draft, change] = useState<SessionSettings>(() => (custom ? { ...initial, model: '' } : initial))
  const [manual, setManual] = useState(!!custom)
  const [resetCount, reset] = useState(0)
  const [saving, save] = useState(false)
  if (!s.agent) return null
  const conflict = JSON.stringify(initial) !== JSON.stringify(s.settings ?? defaults)
  return (
    <Dialog title={tr('会话设置')}>
      <form
        className="body stack"
        onSubmit={async (e) => {
          e.preventDefault()
          if (saving || conflict) return
          save(true)
          const result = await act('update', { id: s.id, settings: draft })
          save(false)
          if (result) {
            rememberLaunch(data, 'worker', s.id)
            open(null)
            notify(tr('已保存，下一条消息生效'))
          }
        }}
      >
        <div className="settings-context">
          <Logo agent={s.agent} size={17} />
          {agents[s.agent]}
          <span>·</span>
          <span>{sessionTitle(s)}</span>
        </div>
        <SettingFields key={resetCount} agent={s.agent} value={draft} change={change} custom={manual} />
        {conflict ? (
          <p className="error">{tr('此会话已在其他端更新，请重新打开设置。')}</p>
        ) : (
          <p className="muted">
            {s.activeRun ? tr('当前任务继续使用原设置。') : ''}
            {tr('仅对当前会话的后续消息生效。')}
            {data.demo ? tr('演示环境只模拟执行。') : tr('实际可用模型取决于执行端账号。')}
          </p>
        )}
        <div className="between session-footer">
          <button
            type="button"
            className="reset-options"
            onClick={() => {
              change(defaults)
              setManual(false)
              reset((n) => n + 1)
            }}
          >
            <RotateCcw size={14} />
            {tr('恢复默认')}
          </button>
          <button
            className="btn primary"
            disabled={saving || conflict || (!!draft.model && !modelPattern.test(draft.model))}
          >
            {tr('保存设置')}
          </button>
        </div>
      </form>
    </Dialog>
  )
}

type Field = 'model' | 'effort' | 'mode'
export function RunControls({
  session: s,
  saving,
  setSaving,
}: {
  session: Session
  saving: boolean
  setSaving: (v: boolean) => void
}) {
  const { data, act, open, notify } = useUI()
  const agent = s.agent!
  const selected = s.settings ?? defaults
  const [field, show] = useState<Field>()
  const area = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!field) return
    function outside(e: Event) {
      if (!area.current?.contains(e.target as Node)) show(undefined)
    }
    function key(e: KeyboardEvent) {
      if (e.key === 'Escape') show(undefined)
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
      document.removeEventListener('keydown', key)
    }
  }, [field])
  const options = data.models[agent] ?? fallback[agent]
  const efforts = effortOptions(data.models, agent, selected.model)
  const title = { model: tr('选择模型'), effort: tr('思考强度'), mode: tr('工作模式') }
  const viewModel = selected.model ? modelName(agent, selected.model) : tr('默认模型')
  function toggle(f: Field) {
    show(f === field ? undefined : f)
  }
  async function apply(patch: Partial<SessionSettings>) {
    show(undefined)
    setSaving(true)
    const result = await act('update', { id: s.id, settings: patch })
    if (result) rememberLaunch(data, 'worker', s.id)
    setSaving(false)
    if (result && s.activeRun) notify(tr('已保存，当前任务不受影响'))
  }
  function edit(custom = false) {
    show(undefined)
    open({ type: 'settings', id: s.id, custom })
  }
  return (
    <div ref={area} className="run-controls">
      <button
        className="run-model"
        aria-label={tr('选择模型，当前 ') + viewModel}
        aria-expanded={field === 'model'}
        title={title.model + ' · ' + viewModel}
        disabled={saving}
        onClick={() => toggle('model')}
      >
        <Logo agent={agent} size={16} />
        <span>{viewModel}</span>
        <ChevronDown size={13} />
      </button>
      <button
        className="run-effort"
        aria-label={tr('思考强度，当前 ') + tr(effortNames[selected.effort])}
        aria-expanded={field === 'effort'}
        title={tr('思考强度')}
        disabled={saving}
        onClick={() => toggle('effort')}
      >
        <Brain size={15} />
        <span className="effort-prefix">{tr('思考')}</span>
        {tr(effortNames[selected.effort])}
        <ChevronDown size={13} />
      </button>
      <button
        className="run-mode"
        aria-label={tr('工作模式，当前 ') + tr(modeName(agent, selected.mode))}
        aria-expanded={field === 'mode'}
        title={tr(modeName(agent, selected.mode))}
        disabled={saving}
        onClick={() => toggle('mode')}
      >
        <ShieldCheck size={15} />
        <span>{tr(modeName(agent, selected.mode))}</span>
        <ChevronDown size={13} />
      </button>
      <button
        className={'run-settings ' + (selected.instructions ? 'configured' : '')}
        title={tr('会话设置')}
        aria-label={tr('会话设置')}
        disabled={saving}
        onClick={() => edit()}
      >
        <SlidersHorizontal size={16} />
      </button>
      {field && (
        <div className={'run-popup ' + field} role="group" aria-label={title[field]}>
          <div className="run-popup-head">
            {title[field]}
            <span>{field === 'model' ? agents[agent] : viewModel}</span>
          </div>
          {field === 'model' ? (
            <ModelMenu
              catalog={{ models: options }}
              selected={selected.model}
              locked={saving}
              source={agents[agent]}
              note={(id) =>
                modelPatch(data.models, agent, selected, id).effort !== selected.effort
                  ? tr('切换后使用默认思考强度')
                  : undefined
              }
              select={(id) => apply(modelPatch(data.models, agent, selected, id))}
            />
          ) : (
            <div className="run-items">
              {field === 'effort' &&
                efforts.map((e) => (
                  <button key={e} aria-pressed={selected.effort === e} onClick={() => apply({ effort: e })}>
                    <span>
                      {tr(effortNames[e])} <em>{e !== 'default' ? e : ''}</em>
                      <small>{efforts.length === 1 ? tr('该模型或 CLI 不支持手动设置') : tips[e]}</small>
                    </span>
                    {selected.effort === e && <Check size={16} />}
                  </button>
                ))}
              {field === 'mode' &&
                modeOptions.map((m) => (
                  <button key={m} aria-pressed={selected.mode === m} onClick={() => apply({ mode: m })}>
                    <span>
                      {tr(modeName(agent, m))}
                      <small>{modeTip(agent, m)}</small>
                    </span>
                    {selected.mode === m && <Check size={16} />}
                  </button>
                ))}
            </div>
          )}
          <div className="run-popup-foot">
            {field === 'model' && (
              <button onClick={() => edit(true)}>
                <PenLine size={14} />
                {tr('自定义模型 ID')}
              </button>
            )}
            <button onClick={() => edit()}>
              <SlidersHorizontal size={14} />
              {tr('会话设置')}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
