// Codex repeats the input data URLs in both userMessage events and in the
// thread/start or thread/resume result (request 2). Egri already has the
// original images in the session store. Never rewrite tool inputs or approvals.
const echo =
  /^(?:\{"method":"item\/(?:started|completed)","params":\{"item":\{"type":"userMessage"|\{"id":2,"result":\{"thread":)/
const dataUrl = /("type":"image","url":"data:image\/(?:jpeg|png|webp|gif);base64,)[A-Za-z0-9+/=]+/g

export function appendCodexChunk(buffer: string, part: string) {
  if (!echo.test(buffer.slice(0, 128) + part.slice(0, 128))) return buffer + part
  return compactCodexImages(buffer, part)
}

export function compactCodexImages(buffer: string, part: string) {
  // Keep the complete prefix across chunk boundaries. Removing only the
  // base64 suffix lets the next chunk match the same prefix again.
  const start = Math.max(0, buffer.length - 64)
  const tail = buffer.slice(start) + part
  return buffer.slice(0, start) + tail.replace(dataUrl, '$1')
}
