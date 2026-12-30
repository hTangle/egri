import type { VisionImage } from '../shared.ts'
export function claudeContent(text: string, images?: VisionImage[]) {
  return images?.length
    ? [
        ...images.map(({ mime, data }) => ({
          type: 'image',
          source: { type: 'base64', media_type: mime, data },
        })),
        { type: 'text', text },
      ]
    : text
}
export const imageUrl = (image: VisionImage) => 'data:' + image.mime + ';base64,' + image.data
