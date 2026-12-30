import { ChevronRight, Link2 } from 'lucide-react'
import { nativeChannelPermission, nativePermissions, platformNames, platforms } from '../shared.ts'
import type { RemoteSession, TopicState } from '../shared.ts'
import type { Controls } from './RemoteTools.tsx'
import { Brand, useUI } from './ui.tsx'

function channelStatus(online: boolean, bound: boolean, enabled: boolean, state?: TopicState) {
  if (state === 'retrying') return online ? '投递中断 · 等待自动重试' : '平台离线 · 等待恢复投递'
  if (!online) return '平台离线'
  if (!bound) return '尚未登记本人账号'
  if (!enabled) return '本人私聊 · 未开启'
  if (!state) return '原私聊接力中'
  return {
    unknown: '有消息送达未确认，请核对原话题，勿重复提交',
    failed: '投递失败，请检查平台权限和连接',
    waiting: '已开启 · 等待新消息',
    ready: '本人话题 · 同步中',
  }[state]
}

function FeishuAccess({ s, busy, online, invoke }: Controls & { s: RemoteSession; online: boolean }) {
  const access = s.feishuAccess
  if (!access || s.permission !== 'full-access') return null
  const locked = !access.full && (!online || s.thinking || !!s.queuedCount)
  const change = () => {
    void invoke('feishuAccess', {
      revision: access.revision,
      full: !access.full,
      ...(!access.full ? { confirmFullAccess: true } : {}),
    })
  }
  return (
    <div className="topic-access">
      <small>
        {access.full
          ? '已授权本人话题跳过常规审批。撤销从下一轮生效。'
          : locked
            ? '连接飞书并等任务和队列结束后，可单独授权。'
            : '授权后，本人飞书话题可跳过常规审批、执行命令并访问项目外文件。会话 #' +
              s.id.slice(0, 8) +
              ' · ' +
              s.directory}
      </small>
      <button type="button" className="btn" disabled={busy || locked} onClick={change}>
        {access.full ? '撤销飞书 Full Access' : '授权飞书 Full Access'}
      </button>
    </div>
  )
}

export function TopicSync({ s, invoke, busy }: Controls & { s: RemoteSession }) {
  const { data, go, open } = useUI()
  const destinations = platforms.filter(
    (p) => s.links.includes(p) || (data.connections?.[p] && data.connections[p].origin !== 'empty'),
  )
  return (
    <div className="tool-view">
      <div className="stack">
        <div className="topic-intro">
          <strong>一个开发会话，一个私聊话题</strong>
          <p>
            第一条新消息会在你的私聊里创建话题，重新开启沿用原话题。在话题里回复可继续编程，在主私聊发新消息可单独咨询机器人。
          </p>
          <small>
            同步新消息、助手定稿、问题卡和工具审批。不会补发历史或关闭期间的消息。请留意正文中的代码和敏感信息。
          </small>
        </div>
        {destinations.map((p) => {
          const name = platformNames[p]
          const config = data.connections?.[p]
          const sender = data.me.ids[p]
          const enabled = s.links.includes(p)
          const state = s.topics?.[p]
          const online = data.platforms[p] === 'online'
          const status = channelStatus(online, !!sender, enabled, state)
          const mode = nativeChannelPermission(s.permission, p, s.feishuAccess?.full)
          return (
            <div key={p} className="topic-destination">
              <div className="topic-row">
                <Brand p={p} size={26} />
                <div className="grow">
                  <strong>{name}</strong>
                  <small role="status" className={state === 'failed' || state === 'unknown' ? 'error' : ''}>
                    {status}
                  </small>
                  {state && <small>话题权限 · {nativePermissions[s.agent]?.[mode] ?? mode}</small>}
                </div>
                {enabled ? (
                  <button
                    className="btn"
                    disabled={busy}
                    aria-label={'关闭' + name + '同步'}
                    onClick={() => invoke('unlink', { platform: p })}
                  >
                    关闭同步
                  </button>
                ) : !sender ? (
                  <button
                    className="btn"
                    disabled={busy}
                    onClick={() => open({ type: 'bindSelf', platform: p })}
                  >
                    登记本人账号
                  </button>
                ) : (
                  <button
                    className="btn primary"
                    aria-label={'开启' + name + '同步'}
                    disabled={!online || busy || !config || !s.active || s.local}
                    onClick={() => invoke('syncTopic', { platform: p, revision: config?.revision, sender })}
                  >
                    开启同步
                  </button>
                )}
              </div>
              {state && <FeishuAccess s={s} busy={busy} online={online} invoke={invoke} />}
            </div>
          )
        })}
        {!s.active && <small>恢复会话后可开启同步。</small>}
        {!destinations.length && <p>先接入飞书机器人并登记本人账号，之后各会话可直接开启。</p>}
        <button className="btn" onClick={() => go('channels')}>
          <Link2 />
          平台接入
          <ChevronRight size={14} />
        </button>
        {s.topics?.feishu && (
          <small>
            在本人飞书话题中，可用问题卡回答或跳过提问，用审批卡允许或拒绝工具。网页与飞书先提交的结果生效。按钮需在飞书应用的「事件与回调
            → 回调配置」订阅卡片回传交互（card.action.trigger）。
          </small>
        )}
        <details>
          <summary>话题内可用指令</summary>
          <p>
            <code>!status</code> 查看进度、待答问题及待审批操作，<code>!stop</code> 中断任务，
            <code>!leave</code> 关闭此话题同步。
          </p>
          <p>
            问题卡按钮不可用时，按卡片中的指引用 <code>!answer 请求ID 答案</code> 回答，或用{' '}
            <code>!skip 请求ID</code> 跳过。直接留言仍会排到下一轮。
          </p>
          <p>
            <code>!history</code> 查看本次开启后的最近消息。用 <code>!queue</code> 查看排队消息，
            <code>!pause</code> 或 <code>!continue</code> 暂停或继续。
          </p>
        </details>
      </div>
    </div>
  )
}
