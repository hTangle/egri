import type { Result } from '../shared.ts'
import { failureNotices } from './reply-progress.ts'
import { hasToolMarkup } from './tool-markup.ts'
export { hasToolMarkup }

export function failedToolReply(result: Result): Result {
  return result.answer && hasToolMarkup(result.answer)
    ? { failure: 'toolProtocol', error: failureNotices.toolProtocol, usage: result.usage }
    : result
}
