import { useState } from 'react'
import { Images } from 'lucide-react'
import { pictureLimits } from '../shared.ts'
import { useUI } from './ui.tsx'
import './pictures.css'

export function PictureSettings() {
  const { data, act, notify } = useUI()
  const [value, setValue] = useState(String(data.pictureLimit))
  const [saving, setSaving] = useState(false)
  const limit = Number(value)
  const valid = Number.isInteger(limit) && limit >= 1 && limit <= pictureLimits.max
  return (
    <form
      className="row picture-settings"
      onSubmit={async (event) => {
        event.preventDefault()
        if (!valid || saving || limit === data.pictureLimit) return
        setSaving(true)
        const result = await act('image-settings', { limit, previous: data.pictureLimit })
        setSaving(false)
        if (result?.ok) notify('网页和飞书每条消息最多可添加 ' + limit + ' 张图片')
      }}
    >
      <Images size={24} />
      <div className="grow">
        <strong>
          <label htmlFor="picture-limit">每条消息的图片上限</label>
        </strong>
        <p>网页和飞书共用，可设为 1 至 {pictureLimits.max} 张。单张最多 10 MiB。</p>
      </div>
      <div className="picture-count">
        <input
          id="picture-limit"
          type="number"
          inputMode="numeric"
          min={1}
          max={pictureLimits.max}
          required
          disabled={saving}
          value={value}
          onChange={(event) => setValue(event.target.value)}
        />
        张
        <button className="btn" type="submit" disabled={!valid || saving || limit === data.pictureLimit}>
          保存上限
        </button>
        <button
          type="button"
          className="link"
          disabled={saving || limit === pictureLimits.default}
          onClick={() => setValue(String(pictureLimits.default))}
        >
          恢复默认
        </button>
      </div>
    </form>
  )
}
