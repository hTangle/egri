import { useState } from 'react'
import ImagePreview from './ImagePreview.tsx'

export function PreviewImage({ image, name }: { image: string; name: string }) {
  const [zoom, setZoom] = useState(false)
  return (
    <div className="document-image">
      <button title="放大查看" onClick={() => setZoom(true)}>
        <img src={image} alt={name} />
      </button>
      {zoom && <ImagePreview index={0} slides={[{ src: image, alt: name }]} close={() => setZoom(false)} />}
    </div>
  )
}
