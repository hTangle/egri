import { tr } from './i18n.ts'
import { isValidElement, useRef, useState, type ReactNode } from 'react'
import { Copy, WrapText } from 'lucide-react'
import { useUI } from './ui.tsx'

export function MarkdownCode({ children }: { children?: ReactNode }) {
  const { copy } = useUI()
  const ref = useRef<HTMLPreElement>(null)
  const [wrap, toggle] = useState(false)
  const lang =
    isValidElement<{ className?: string }>(children) &&
    children.props.className?.match(/(?:^|\s)language-([^\s]+)/)?.[1]
  return (
    <div className="code-sample">
      <div className="code-bar">
        <span>{lang || tr('代码')}</span>
        <button
          type="button"
          aria-label={tr('代码自动换行')}
          aria-pressed={wrap}
          title={tr('自动换行')}
          onClick={() => toggle(!wrap)}
        >
          <WrapText size={15} />
        </button>
        <button
          type="button"
          aria-label={tr('复制代码')}
          onClick={() => copy(ref.current?.textContent ?? '')}
        >
          <Copy size={14} />
          {tr('复制')}
        </button>
      </div>
      <pre dir="ltr" ref={ref} data-wrap={wrap} tabIndex={0}>
        {children}
      </pre>
    </div>
  )
}
