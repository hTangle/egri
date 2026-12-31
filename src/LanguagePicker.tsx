import { Languages } from 'lucide-react'
import { useState } from 'react'
import { setLanguage, useLanguage, tr, type Language } from './i18n.ts'

export function LanguagePicker() {
  const preference = useLanguage()
  const [saved, save] = useState(true)
  return (
    <div>
      <label className="language-picker">
        <Languages size={16} aria-hidden />
        {tr('界面语言')}
        <select value={preference} onChange={(e) => save(setLanguage(e.target.value as Language))}>
          <option value="auto">{tr('跟随浏览器')}</option>
          <option value="zh" lang="zh-CN">
            简体中文
          </option>
          <option value="en" lang="en">
            English
          </option>
        </select>
      </label>
      {!saved && <small role="status">{tr('当前浏览器无法保存设置，刷新后将恢复原样。')}</small>}
    </div>
  )
}
