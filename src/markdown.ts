import cjkEmphasis from 'remark-cjk-friendly/parseOnly'
import cjkStrikethrough from 'remark-cjk-friendly-gfm-strikethrough/parseOnly'
import remarkGfm from 'remark-gfm'
import type { PluggableList } from 'unified'

// Apply CJK delimiter rules after GFM, leaving the source and code spans untouched.
export const markdownPlugins: PluggableList = [remarkGfm, cjkEmphasis, cjkStrikethrough]
