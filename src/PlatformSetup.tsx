import { tr } from './i18n.ts'
import { useState } from 'react'
import { BotModel } from './BotModel.tsx'
import { Link2, Plus } from 'lucide-react'
import { directHandlers, platformNames, replyPolicies } from '../shared.ts'
import type { Platform, PlatformConfig, PlatformConfigs } from '../shared.ts'
import { Badge, Brand, Dialog, backendNames, platformStatus, useUI } from './ui.tsx'
import type { Modal } from './ui.tsx'
import './platform-setup.css'

const fields = {
  feishu: [
    'App ID',
    'App Secret',
    '在飞书开放平台创建企业自建应用，开启机器人能力。连接后选择长连接接收事件，订阅 im.message.receive_v1。使用开发话题审批按钮时，在「回调配置」选择长连接并添加 card.action.trigger。授权收发消息并发布应用。',
    'https://open.feishu.cn/app',
  ],
}

function BindSelf({ p, config }: { p: Platform; config: PlatformConfig }) {
  const { act, open, notify, data } = useUI()
  const [revision] = useState(config.revision)
  const [accountId, change] = useState('')
  const [pending, wait] = useState(false)
  const name = tr(platformNames[p])
  const stale = revision !== config.revision || !!data.me.ids[p]
  return (
    <Dialog title={tr('绑定我的') + name + tr('账号')}>
      <form
        className="body stack"
        onSubmit={async (e) => {
          e.preventDefault()
          if (stale || pending || !accountId.trim()) return
          wait(true)
          const result = await act('platform', {
            op: 'bindSelf',
            platform: p,
            revision,
            accountId: accountId.trim(),
          })
          wait(false)
          if (result) {
            open(null)
            notify(tr('已绑定本人账号，可在') + name + tr('中私聊机器人。'))
          }
        }}
      >
        <p>
          {tr('在')}
          {name}
          {tr('中找到已接入的机器人，私聊发送')} <code>!id</code>
          {tr('。将回复里的「账号 ID」填入下方，请留意区分「会话 ID」。')}
        </p>
        <label>
          {name}
          {tr('账号 ID')}
          <input
            autoComplete="off"
            required
            maxLength={128}
            value={accountId}
            onChange={(e) => change(e.target.value)}
          />
        </label>
        <small>
          {tr(
            '只绑定你自己的账号。绑定后，该账号可以在私聊中接续本机开发会话和处理审批。为同事授权请前往「成员权限」。',
          )}
        </small>
        {stale && (
          <p role="alert" className="error">
            {tr('平台或账号绑定已变化，请关闭后重新打开。')}
          </p>
        )}
        <button className="btn primary" disabled={pending || stale || !accountId.trim()}>
          {tr('确认绑定本人账号')}
        </button>
      </form>
    </Dialog>
  )
}

type Route = Extract<Modal, { type: 'platform' | 'bindSelf' }>
export default function PlatformSetup({ modal, configs }: { modal: Route; configs: PlatformConfigs }) {
  if (modal.type === 'bindSelf') return <BindSelf p={modal.platform} config={configs[modal.platform]} />
  return (
    <Setup key={modal.platform} p={modal.platform} config={configs[modal.platform]} botId={modal.botId} />
  )
}

function Setup({ p, config, botId }: { p: Platform; config: PlatformConfig; botId?: string }) {
  const { data, open, notify, act } = useUI()
  const [revision] = useState(config.revision)
  const available = directHandlers.filter((type) =>
    type === 'personal' ? data.personalAssistant : type === 'model' ? data.model : data.botWorker,
  )
  const [target, pick] = useState(botId || config.bot || (available.length ? 'direct/' + available[0] : ''))
  const direct = available.find((type) => 'direct/' + type === target)
  const [model, setModel] = useState<string>()
  const [prompt, instruct] = useState('')
  const [policy, mode] = useState('auto')
  const [pending, confirm] = useState<'connect' | 'remove' | 'replace'>()
  const replacing = pending === 'replace'
  const [busy, wait] = useState(false)
  const original = data.bots.find((b) => b.id === config.bot)
  const bot = data.bots.find((b) => b.id === target)
  const canSave = !!direct || !!bot?.enabled
  const configured = config.origin !== 'empty'
  const status = data.platforms[p]
  const stale = config.revision !== revision
  const disabled = busy || stale
  const [first, second, hint, site] = fields[p]
  const error = config.unreadable
    ? tr('无法读取原有配置，请恢复数据目录中的 platform.key 或移除旧接入。')
    : status === 'error'
      ? tr('连接异常。请核对应用凭据、网络和长连接设置，然后重试。')
      : ''
  async function apply(body: object, message: string) {
    if (disabled) return
    wait(true)
    const result = await act('platform', { platform: p, revision, ...body })
    wait(false)
    if (result) {
      open(null)
      notify(message)
    }
  }
  return (
    <Dialog
      title={
        replacing
          ? tr('更换飞书应用')
          : (configured ? tr('管理') : tr('接入')) + tr(platformNames[p]) + tr('机器人')
      }
    >
      <form
        className="body stack platform-setup"
        onSubmit={(e) => {
          e.preventDefault()
          if (pending === 'remove') return
          const form = new FormData(e.currentTarget)
          const identity = String(form.get('identity') ?? '').trim(),
            secret = String(form.get('secret') ?? '').trim()
          if ((identity || secret || !configured || replacing) && (!identity || !secret))
            return notify(tr('请同时填写两个凭据字段'))
          if (replacing) {
            void apply(
              { op: 'replaceFeishu', credentials: { identity, secret }, confirm: true },
              tr('已切换到新飞书应用。请在新机器人私聊发送 !id，重新绑定账号。'),
            )
            return
          }
          const enabled = pending === 'connect'
          void apply(
            {
              op: 'save',
              ...(direct ? { preset: { backend: direct, prompt, policy, model } } : { bot: target }),
              enabled,
              ...(identity && secret ? { credentials: { identity, secret } } : {}),
            },
            enabled ? tr('已发起连接，请查看平台状态') : tr('配置已保存，当前未连接'),
          )
        }}
      >
        <div className="platform-heading">
          <Brand p={p} size={28} />
          <strong className="grow">
            {replacing ? tr('当前飞书应用') : tr(platformNames[p]) + tr('来信 → 工作台处理 → 原会话回复')}
          </strong>
          <Badge state={status === 'online' ? 'ok' : status === 'error' ? 'warn' : 'gray'}>
            {status === 'offline' && configured ? tr('已断开') : platformStatus[status]}
          </Badge>
        </div>
        {error && !replacing && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        {stale && (
          <p role="alert" className="error">
            {tr('配置已变化，请关闭后重新打开。')}
          </p>
        )}
        {config.origin === 'environment' && (
          <p>{tr('当前沿用启动配置。保存后由工作台管理，原配置文件保持不变。')}</p>
        )}
        {replacing ? (
          <p>
            {tr('填入新应用的两项凭据。工作台会先验证飞书长连接，成功后才切换。验证失败时保留原接入。')}
          </p>
        ) : (
          <>
            <div className="platform-fields">
              <label>
                {tr('消息处理 Agent')}
                <select
                  aria-label={tr('消息处理 Agent')}
                  required
                  value={target}
                  disabled={disabled || !!pending}
                  onChange={(e) => {
                    pick(e.target.value)
                    setModel(undefined)
                  }}
                >
                  <option value="">{tr('请选择处理方式')}</option>
                  {!!available.length && (
                    <optgroup label={tr('直接使用')}>
                      {available.map((v) => (
                        <option key={v} value={'direct/' + v}>
                          {backendNames[v]}
                          {v === 'model' ? ' · ' + data.model : ''}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {!!data.bots.length && (
                    <optgroup label={tr('已配置的智能体')}>
                      {data.bots.map((b) => (
                        <option value={b.id} key={b.id} disabled={!b.enabled}>
                          {b.name} · {backendNames[b.backend]}
                          {b.enabled ? '' : tr('（已停用）')}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
              </label>
              <button
                className="link"
                type="button"
                disabled={disabled || !!pending}
                onClick={() => open({ type: 'bot', platform: p })}
              >
                <Plus size={15} />
                {tr('新建智能体')}
              </button>
            </div>
            {direct && (
              <>
                <BotModel
                  key={direct}
                  backend={direct}
                  value={model}
                  change={setModel}
                  disabled={!!pending || disabled}
                />
                <label>
                  {tr('回复方式')}
                  <select
                    value={policy}
                    disabled={!!pending || disabled}
                    onChange={(e) => mode(e.target.value)}
                  >
                    {Object.entries(replyPolicies).map(([k, v]) => (
                      <option key={k} value={k}>
                        {tr(v)}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {tr('处理指令（可选）')}
                  <textarea
                    rows={2}
                    placeholder={tr('例如，结合问题给出排查步骤，缺少信息时先追问。')}
                    value={prompt}
                    maxLength={6000}
                    disabled={!!pending || disabled}
                    onChange={(e) => instruct(e.target.value)}
                  />
                </label>
              </>
            )}
            <small>
              {direct
                ? tr('保存后可在「智能体」中调整处理指令和技能。')
                : bot
                  ? tr('使用「') +
                    bot.name +
                    tr('」的配置，') +
                    tr(replyPolicies[bot.policy || 'auto']) +
                    tr('。') +
                    (bot.model ? tr('默认模型为 ') + bot.model + tr('。') : '')
                  : tr('请先配置可用的智能体。')}
              {direct === 'personal'
                ? tr(
                    '私聊限所有者。默认响应所有群的 @，读取近期讨论并按群记忆。未 @ 时仅考虑明确求助。群问答使用你的模型额度，可在「群问答设置」调整。',
                  )
                : bot?.backend === 'personal'
                  ? tr('私聊限所有者。群问答沿用此助手的默认规则和单群例外。')
                  : tr('成员权限和群规则决定哪些消息会被处理。')}
            </small>
            {original && target && target !== original.id && (
              <p className="error">
                {tr('将改用新的处理配置。原智能体「')}
                {original.name}
                {tr('」停止同步该平台，已有开发接力保留。')}
              </p>
            )}
          </>
        )}
        {configured && !config.unreadable && !replacing && pending !== 'remove' && (
          <div className="between">
            <strong>{tr('应用凭据')}</strong>
            <button type="button" className="link" disabled={disabled} onClick={() => confirm('replace')}>
              {tr('更换飞书应用')}
            </button>
          </div>
        )}
        <div className="platform-keys">
          {[first, second].map((label, i) => (
            <label key={label}>
              {replacing ? tr('新 ') + label : label}
              <input
                type={i ? 'password' : 'text'}
                name={i ? 'secret' : 'identity'}
                placeholder={configured && !replacing ? tr('已保存，留空保留') : tr('请输入 ') + label}
                readOnly={(!!pending && !replacing) || disabled}
                autoComplete="new-password"
                spellCheck={false}
                required={!configured || replacing}
                maxLength={2048}
              />
            </label>
          ))}
        </div>
        <small>
          {tr('凭据加密保存在工作台服务端。')}
          {!configured
            ? tr('仅保存不会启动连接。')
            : !replacing && tr('更新密钥请填原 App ID 和新 App Secret。')}
        </small>
        <details>
          <summary>{tr('如何获取凭据并配置权限？')}</summary>
          <p>{tr(hint)}</p>
          <p>
            {tr('要在原消息下显示处理和完成表情，请在应用的「权限管理」中开通「发送、删除消息表情回复」')}
            <code>im:message.reactions:write_only</code>
            {tr('，发布并使权限生效。表情不可用时，咨询仍可通过进度卡和文字回复。')}
          </p>
          <p>
            {tr('处理图片需要「获取与上传图片或文件资源」')}
            <code>im:resource</code>
            {tr('，并订阅接收消息事件。发布新版本后生效。')}
          </p>
          <p>
            {tr('群总结需开通读取消息权限（如')} <code>im:message:readonly</code>
            {tr('）和获取群组中所有消息')} <code>im:message.group_msg</code>
            {tr('。未 @ 时主动参与也需要收到普通群消息。')}
          </p>
          <a href={site} target="_blank" rel="noreferrer">
            {tr('打开')}
            {tr(platformNames[p])}
            {tr('管理后台 ↗')}
          </a>
        </details>
        {replacing ? (
          <div className="stack group">
            <p>
              {tr('保留')}
              {original ? tr('智能体「{0}」、', original.name) : ''}
              {tr('聊天历史。新应用会自动连接并接收消息。')}
            </p>
            <p role="alert">
              {tr('切换后，旧应用将断开，当前飞书账号绑定（')}
              {data.members.filter((m) => m.ids.feishu).length}{' '}
              {tr(
                '人）、会话同步和未执行的飞书私聊消息将清除。个人助手保留默认群规则，清除仓库授权、单群例外、群记忆和待审核申请。请重新绑定账号并核对单群例外。',
              )}
            </p>
            <div className="platform-buttons">
              <button className="btn" type="button" disabled={busy} onClick={() => confirm(undefined)}>
                {tr('取消')}
              </button>
              <button className="btn primary" type="submit" disabled={disabled}>
                {busy ? tr('正在验证连接…') : tr('确认更换并连接')}
              </button>
            </div>
          </div>
        ) : pending === 'remove' ? (
          <div className="stack group">
            <p role="alert">
              {tr(
                '移除后将断开连接，删除工作台保存的凭据，解除此平台所有成员的账号绑定和会话同步，移除待执行的私聊消息。聊天历史和智能体配置保留。 个人助手保留默认群规则，清除仓库授权、单群例外、群记忆和待审核申请。',
              )}
            </p>
            <div className="platform-buttons">
              <button type="button" className="btn" onClick={() => confirm(undefined)}>
                {tr('取消')}
              </button>
              <button
                type="button"
                className="btn danger"
                disabled={disabled}
                onClick={() => void apply({ op: 'remove', confirm: true }, tr('已移除接入'))}
              >
                {tr('确认移除')}
              </button>
            </div>
          </div>
        ) : pending === 'connect' ? (
          <div className="stack group">
            <p>
              {tr('连接后会开始接收真实消息，由「')}
              {direct ? backendNames[direct] : bot?.name}
              {tr('」按所选策略处理，已关联的开发会话也会同步。下次启动工作台将自动重连。')}
            </p>
            <div className="platform-buttons">
              <button type="button" className="btn" disabled={busy} onClick={() => confirm(undefined)}>
                {tr('取消')}
              </button>
              <button className="btn primary" type="submit" disabled={disabled || !canSave}>
                {tr('确认连接')}
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="platform-buttons">
              <button className="btn" type="submit" disabled={disabled || !canSave || config.unreadable}>
                {config.enabled ? tr('保存并断开') : tr('仅保存')}
              </button>
              <button
                className="btn primary"
                type="button"
                disabled={disabled || !canSave || config.unreadable}
                onClick={(e) => {
                  e.preventDefault()
                  if (e.currentTarget.form?.reportValidity()) confirm('connect')
                }}
              >
                <Link2 size={16} />
                {status === 'error' ? tr('重新连接') : tr('保存并连接')}
              </button>
            </div>
            {configured && (
              <div className="between">
                <button
                  type="button"
                  disabled={disabled}
                  className="link danger"
                  onClick={() => confirm('remove')}
                >
                  {tr('移除接入')}
                </button>
                {config.enabled && !config.unreadable && (
                  <button
                    type="button"
                    className="link"
                    disabled={disabled}
                    onClick={() => void apply({ op: 'disconnect' }, tr('已断开，保留原配置'))}
                  >
                    {tr('断开连接')}
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </form>
    </Dialog>
  )
}
