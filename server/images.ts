import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import sharp from 'sharp'
import { z } from 'zod'
import { pictureLimits, pictureLimitMessage, pictureBytes, type VisionImage } from '../shared.ts'
import { ensure, Problem } from './hub.ts'

export const imageIds = z
  .array(z.string().uuid())
  .min(1)
  .max(pictureLimits.max)
  .refine((v) => new Set(v).size === v.length)
  .optional()
export type Picture = { bytes: Buffer; mime: VisionImage['mime'] }
const day = 86400000
let decoding = 0

// Decode only raster formats. Re-encoding also drops EXIF, GPS and embedded metadata.
export async function normalizePicture(input: Buffer): Promise<Picture> {
  ensure(input.length > 0 && input.length <= pictureBytes, '每张图片不能超过 10 MB', 413)
  const valid =
    input.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ||
    (input[0] === 255 && input[1] === 216 && input[2] === 255) ||
    (input.toString('ascii', 0, 4) === 'RIFF' && input.toString('ascii', 8, 12) === 'WEBP') ||
    /^GIF8[79]a/.test(input.toString('ascii', 0, 6))
  ensure(valid, '请上传 PNG、JPEG、WebP 或 GIF 图片', 415)
  ensure(decoding < 4, '图片处理繁忙，请稍后重试', 429)
  decoding++
  try {
    const img = sharp(input, { limitInputPixels: 40000000, pages: 1, failOn: 'error' })
    const meta = await img.metadata()
    const raster = img
      .rotate()
      .resize(2048, 2048, { fit: 'inside', withoutEnlargement: true })
      .toColourspace('srgb')
    if (meta.format !== 'jpeg') {
      const bytes = await raster.clone().png().toBuffer()
      if (bytes.length <= 1400000) return { mime: 'image/png', bytes }
    }
    let bytes = await raster.clone().flatten({ background: '#fff' }).jpeg({ quality: 90 }).toBuffer()
    if (bytes.length > 1400000)
      bytes = await sharp(bytes)
        .resize(1536, 1536, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 80 })
        .toBuffer()
    if (bytes.length > 1400000) throw Error()
    return { mime: 'image/jpeg', bytes }
  } catch {
    throw new Problem('图片已损坏、尺寸过大或格式不支持，请换一张图片', 415)
  } finally {
    decoding--
  }
}

export class ImageStore {
  private db: DatabaseSync
  constructor(db: DatabaseSync) {
    this.db = db
    db.exec(`CREATE TABLE IF NOT EXISTS egri_images(
      id TEXT PRIMARY KEY, session TEXT NOT NULL, mime TEXT NOT NULL, bytes BLOB NOT NULL,
      expires INTEGER NOT NULL
    );CREATE INDEX IF NOT EXISTS egri_images_expiry ON egri_images(expires);
    CREATE TABLE IF NOT EXISTS egri_image_settings(
      id INTEGER PRIMARY KEY CHECK(id=1), max_pictures INTEGER NOT NULL
    );`)
  }
  get limit(): number {
    const row = this.db.prepare('SELECT max_pictures FROM egri_image_settings WHERE id=1').get()
    return row ? Number(row.max_pictures) : pictureLimits.default
  }
  setLimit(value: number, previous: number) {
    ensure(Number.isInteger(value) && value >= 1 && value <= pictureLimits.max, '图片数量上限无效')
    ensure(this.limit === previous, '图片数量上限已更新，请刷新后重试', 409)
    this.db.prepare('INSERT OR REPLACE INTO egri_image_settings(id, max_pictures) VALUES(1, ?)').run(value)
  }
  checkCount(count: number) {
    const limit = this.limit
    ensure(count > 0 && count <= limit, pictureLimitMessage(limit))
    return limit
  }
  put(session: string, picture: Picture) {
    const id = randomUUID()
    this.db
      .prepare('INSERT INTO egri_images VALUES(?,?,?,?,?)')
      .run(id, session, picture.mime, picture.bytes, Date.now() + day)
    return id
  }
  retain(session: string, ids?: string[]) {
    if (!ids) return
    this.checkCount(ids.length)
    const update = this.db.prepare(
      'UPDATE egri_images SET expires=? WHERE id=? AND session=? AND expires>?',
    )
    for (const id of ids)
      ensure(
        update.run(Date.now() + 30 * day, id, session, Date.now()).changes,
        '图片已过期或不属于此会话，请重新添加',
        400,
      )
  }
  checkAvailable(session: string, ids?: string[]) {
    if (!ids?.length) return
    const query = this.db.prepare('SELECT 1 FROM egri_images WHERE id=? AND session=? AND expires>?')
    for (const id of ids) ensure(query.get(id, session, Date.now()), '图片不存在或已过期', 404)
  }
  get(session: string, id: string): Picture {
    const r = this.db
      .prepare('SELECT mime,bytes FROM egri_images WHERE id=? AND session=? AND expires>?')
      .get(id, session, Date.now())
    ensure(r, '图片不存在或已过期', 404)
    return { mime: r.mime as Picture['mime'], bytes: Buffer.from(r.bytes as Uint8Array) }
  }
  load(session: string, ids?: string[]): VisionImage[] | undefined {
    return ids?.map((id) => {
      const picture = this.get(session, id)
      return { mime: picture.mime, data: picture.bytes.toString('base64') }
    })
  }
  cleanup() {
    this.db.prepare('DELETE FROM egri_images WHERE expires<=?').run(Date.now())
  }
}
