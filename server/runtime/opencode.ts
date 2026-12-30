import { acp } from './acp.ts'
import type { Factory } from './protocol.ts'

export const opencode: Factory = (prompt, ch) => acp(prompt, ch, { name: 'OpenCode', args: ['acp'] })
