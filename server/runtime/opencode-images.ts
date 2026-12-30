import sharp from 'sharp'
import type { VisionImage } from '../../shared.ts'

// OpenCode ACP 2.2.5 rejects pending SSE events over 10 MiB. Leave room for
// the prompt and JSON metadata. Only change the copies sent to this CLI.
const budget = 9 * 1024 * 1024

async function fit(image: VisionImage, allowance: number): Promise<VisionImage> {
  const raster = sharp(Buffer.from(image.data, 'base64')).flatten({ background: '#fff' })
  for (const [size, quality] of [
    [2048, 90],
    [2048, 76],
    [1536, 74],
    [1024, 72],
    [768, 68],
    [512, 65],
    [320, 60],
  ]) {
    const bytes = await raster
      .clone()
      .resize(size, size, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality })
      .toBuffer()
    if (Math.ceil(bytes.length / 3) * 4 <= allowance)
      return { mime: 'image/jpeg', data: bytes.toString('base64') }
  }
  throw Error('图片过大')
}

export async function openCodeImages(images: VisionImage[], signal: AbortSignal) {
  let remaining = budget
  if (images.reduce((total, image) => total + image.data.length, 0) <= remaining) return images
  // Preserve small screenshots and distribute their unused allowance among larger ones.
  const order = images.map((_, i) => i).sort((a, b) => images[a].data.length - images[b].data.length)
  const output = [...images]
  for (const [i, index] of order.entries()) {
    signal.throwIfAborted()
    const share = Math.floor(remaining / (images.length - i))
    if (images[index].data.length > share) output[index] = await fit(images[index], share)
    remaining -= output[index].data.length
  }
  return output
}
