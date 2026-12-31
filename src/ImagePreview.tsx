import { tr } from './i18n.ts'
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
        Lightbox: tr('图片预览'),
        Close: tr('关闭预览'),
        Previous: tr('上一张'),
        Next: tr('下一张'),
        'Photo gallery': tr('图片列表'),
        Carousel: tr('轮播'),
        Slide: tr('图片'),
        '{index} of {total}': tr('第 {index} 张，共 {total} 张'),
      }}
      render={{
        buttonPrev: multiple ? undefined : () => null,
        buttonNext: multiple ? undefined : () => null,
        iconClose: () => <X size={22} />,
        iconPrev: () => <ChevronLeft size={24} />,
        iconNext: () => <ChevronRight size={24} />,
        iconError: () => <span>{tr('图片不可用或已过期')}</span>,
        buttonZoom: ({ zoom, minZoom, maxZoom, disabled, zoomIn, zoomOut, changeZoom }) => (
          <div className="preview-zoom" role="group" aria-label={tr('缩放图片')}>
            <button
              type="button"
              aria-label={tr('缩小')}
              title={tr('缩小')}
              disabled={disabled || zoom <= minZoom}
              onClick={zoomOut}
            >
              <Minus size={19} />
            </button>
            <button
              type="button"
              aria-label={tr('重置缩放')}
              title={tr('重置缩放')}
              disabled={disabled}
              onClick={() => changeZoom(1)}
            >
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              aria-label={tr('放大')}
              title={tr('放大')}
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
