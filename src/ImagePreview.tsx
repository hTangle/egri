import { ChevronLeft, ChevronRight, Minus, Plus, X } from 'lucide-react'
import Lightbox, { type SlideImage } from 'yet-another-react-lightbox'
import Zoom from 'yet-another-react-lightbox/plugins/zoom'
import Counter from 'yet-another-react-lightbox/plugins/counter'
import 'yet-another-react-lightbox/styles.css'
import 'yet-another-react-lightbox/plugins/counter.css'
import './image-preview.css'

type PreviewProps = { slides: SlideImage[]; index: number; close: () => void }

export default function ImagePreview({ slides, index, close }: PreviewProps) {
  const multiple = slides.length > 1
  return (
    <Lightbox
      open
      className={multiple ? 'picture-view picture-gallery' : 'picture-view'}
      slides={slides}
      index={index}
      close={close}
      plugins={multiple ? [Zoom, Counter] : [Zoom]}
      carousel={{ finite: true, padding: 12, imageFit: 'contain' }}
      controller={{ closeOnBackdropClick: true, closeOnPullDown: true }}
      portal={{
        container: {
          onClick: (e) => {
            if (e.target === e.currentTarget) close()
          },
        },
      }}
      zoom={{ scrollToZoom: true, maxZoomPixelRatio: 4, zoomInMultiplier: 1.5 }}
      animation={{ fade: 150, swipe: 220, zoom: 180 }}
      labels={{
        Lightbox: '图片预览',
        Close: '关闭预览',
        Previous: '上一张',
        Next: '下一张',
        'Photo gallery': '图片列表',
        Carousel: '轮播',
        Slide: '图片',
        '{index} of {total}': '第 {index} 张，共 {total} 张',
      }}
      render={{
        buttonPrev: multiple ? undefined : () => null,
        buttonNext: multiple ? undefined : () => null,
        iconClose: () => <X size={22} />,
        iconPrev: () => <ChevronLeft size={24} />,
        iconNext: () => <ChevronRight size={24} />,
        iconError: () => <span>图片不可用或已过期</span>,
        buttonZoom: ({ zoom, minZoom, maxZoom, disabled, zoomIn, zoomOut, changeZoom }) => (
          <div className="preview-zoom" role="group" aria-label="缩放图片">
            <button
              type="button"
              aria-label="缩小"
              title="缩小"
              disabled={disabled || zoom <= minZoom}
              onClick={zoomOut}
            >
              <Minus size={19} />
            </button>
            <button
              type="button"
              aria-label="重置缩放"
              title="重置缩放"
              disabled={disabled}
              onClick={() => changeZoom(1)}
            >
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              aria-label="放大"
              title="放大"
              disabled={disabled || zoom >= maxZoom}
              onClick={zoomIn}
            >
              <Plus size={19} />
            </button>
          </div>
        ),
      }}
    />
  )
}
