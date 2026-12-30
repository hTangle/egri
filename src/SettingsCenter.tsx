import { useState } from 'react'
import {
  Bell,
  Timer,
  Check,
  ChevronRight,
  CircleUserRound,
  Monitor,
  Moon,
  Palette,
  RotateCcw,
  Server,
  SlidersHorizontal,
  Smartphone,
  Sun,
  Users,
} from 'lucide-react'
import { brand, roles, development } from '../shared.ts'
import { Dialog, useUI } from './ui.tsx'
import { canNavigate } from './Navigation.tsx'
import {
  accents,
  changeAppearance,
  defaults,
  modes,
  sizes,
  spacing,
  useAppearance,
  type Appearance,
} from './appearance.ts'
import './settings-center.css'
import { TimeoutPanel } from './TimeoutPanel.tsx'

const icons = { light: Sun, dark: Moon, system: Monitor }
const entries = Object.entries as <T extends Record<string, string>>(object: T) => [keyof T, string][]

export function SettingsCenter() {
  const { data, open, install, go } = useUI()
  const [tab, show] = useState<'appearance' | 'account' | 'timeouts'>('appearance')
  const [saved, save] = useState(true)
  const prefs = useAppearance()
  const change = (patch: Partial<Appearance>) => save(changeAppearance(patch))
  return (
    <Dialog title="设置中心" wide>
      <div className="preferences">
        <nav aria-label="设置分区">
          <button aria-pressed={tab === 'appearance'} onClick={() => show('appearance')}>
            <Palette size={17} />
            外观与阅读
          </button>
          <button aria-pressed={tab === 'account'} onClick={() => show('account')}>
            <SlidersHorizontal size={17} />
            账号与工作台
          </button>
          {data.timeouts && (
            <button aria-pressed={tab === 'timeouts'} onClick={() => show('timeouts')}>
              <Timer size={17} />
              超时设置
            </button>
          )}
        </nav>
        {tab === 'timeouts' && data.timeouts ? (
          <TimeoutPanel saved={data.timeouts} />
        ) : tab === 'appearance' ? (
          <section key="appearance" className="appearance-options">
            <header>
              <h3>界面主题</h3>
              <button className="link" onClick={() => change(defaults)}>
                <RotateCcw size={14} />
                恢复默认
              </button>
            </header>
            <div className="mode-options" role="group" aria-label="界面主题">
              {entries(modes).map(([mode, label]) => {
                const Icon = icons[mode]
                return (
                  <button key={mode} aria-pressed={prefs.mode === mode} onClick={() => change({ mode })}>
                    <span aria-hidden className={'sample ' + mode}>
                      <i />
                      <i />
                      <i />
                    </span>
                    <span>
                      <Icon size={15} />
                      {label}
                    </span>
                  </button>
                )
              })}
            </div>
            <h4>主题色</h4>
            <div className="accent-options" role="group" aria-label="主题色">
              {entries(accents).map(([accent, label]) => (
                <button
                  key={accent}
                  data-accent={accent}
                  aria-pressed={accent === prefs.accent}
                  onClick={() => change({ accent })}
                >
                  <i>{accent === prefs.accent && <Check size={15} />}</i>
                  {label}
                </button>
              ))}
            </div>
            <div className="reading-options">
              <h4>聊天字号</h4>
              <div role="group" aria-label="聊天字号">
                {entries(sizes).map(([size, label]) => (
                  <button key={size} aria-pressed={prefs.size === size} onClick={() => change({ size })}>
                    {label}
                  </button>
                ))}
              </div>
              <h4>消息间距</h4>
              <div role="group" aria-label="消息间距">
                {entries(spacing).map(([value, label]) => (
                  <button
                    key={value}
                    aria-pressed={prefs.spacing === value}
                    onClick={() => change({ spacing: value })}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <div className="reading-example" aria-label="聊天预览">
              <span>预览一下消息效果</span>
              <div>
                <img src={brand.icon} alt="" width="21" />
                这是当前的聊天字号和消息间距。
              </div>
            </div>
            <small role="status">
              {saved ? '更改即时生效，仅保存在当前浏览器。' : '当前浏览器无法保存设置，刷新后将恢复原样。'}
            </small>
          </section>
        ) : (
          <section key="account" className="preference-links">
            <h3>账号与工作台</h3>
            <button onClick={() => open({ type: 'account' })}>
              <CircleUserRound />
              <span>
                个人账号
                <small>
                  {data.me.name} · {roles[data.me.role]}
                </small>
              </span>
              <ChevronRight />
            </button>
            {canNavigate('tasks', data) && (
              <button
                onClick={() => {
                  open(null)
                  window.dispatchEvent(new Event('egri:open-notices'))
                }}
              >
                <Bell />
                <span>
                  任务提醒<small>查看待办与管理通知方式</small>
                </span>
                <ChevronRight />
              </button>
            )}
            {development(data.me) && (
              <button onClick={() => open({ type: 'workers' })}>
                <Server />
                <span>
                  运行设备<small>检查设备连接与可用项目</small>
                </span>
                <ChevronRight />
              </button>
            )}
            {canNavigate('members', data) && (
              <button
                onClick={() => {
                  open(null)
                  go('members')
                }}
              >
                <Users />
                <span>
                  成员权限<small>管理成员与访问范围</small>
                </span>
                <ChevronRight />
              </button>
            )}
            <button
              onClick={() => {
                open(null)
                install()
              }}
            >
              <Smartphone />
              <span>
                安装应用<small>在桌面或手机上使用 {brand.name}</small>
              </span>
              <ChevronRight />
            </button>
          </section>
        )}
      </div>
    </Dialog>
  )
}
