export type ProjectContext = {
  id: string
  directory: string
  path?: string
  preview?: (link: FileLink) => void
}
export type FileLink = { id: string; path: string; anchor?: string }

export function fileHref(id: string, path: string, anchor = '') {
  return (
    '/#file/' +
    encodeURIComponent(id) +
    '/' +
    encodeURIComponent(path) +
    (anchor ? '?at=' + encodeURIComponent(anchor) : '')
  )
}

export function fileRoute(hash: string): FileLink | undefined {
  const match = /^#file\/(-|[a-f0-9-]{36})\/([^?]+)(?:\?at=(.*))?$/i.exec(hash)
  if (!match) return
  try {
    return {
      id: match[1],
      path: decodeURIComponent(match[2]),
      anchor: match[3] && decodeURIComponent(match[3]),
    }
  } catch {
    return
  }
}

// Interpret paths relative to the current project (or the current document).
// The server independently validates the session, root and actual file.
export function projectLink(href: string, context: ProjectContext, origin: string) {
  if (!href || href.startsWith('//') || href.includes('\\')) return
  let raw = href
  const { directory, id, path } = context
  const absoluteFile = /^file:\/\//i.test(raw)
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      return
    }
    if (
      absoluteFile
        ? !!url.host
        : url.origin !== origin || !/^https?:$/.test(url.protocol) || url.username || url.password
    )
      return
    raw = url.pathname + url.hash
  }
  let name: string, anchor: string
  try {
    name = decodeURIComponent(raw.split(/[?#]/, 1)[0])
    anchor = decodeURIComponent(raw.includes('#') ? raw.slice(raw.indexOf('#') + 1) : '')
  } catch {
    return
  }
  if (!name) return anchor && path ? fileHref(id, path, anchor) : undefined
  if (/[\\\x00-\x1f\x7f]/.test(name)) return
  const root = directory.replace(/\/$/, '') + '/'
  let parts: string[] = []
  if (directory && name.startsWith(root)) name = name.slice(root.length)
  else if (absoluteFile) return
  else if (name.startsWith('/docs/')) name = name.slice(1)
  else if (name.startsWith('/')) return
  else if (path) parts = path.split('/').slice(0, -1)
  for (const part of name.split('/')) {
    if (part === '.') continue
    if (part === '..') {
      if (!parts.length) return
      parts.pop()
    } else if (!part) return
    else parts.push(part)
  }
  const file = parts.join('/')
  if (
    !file ||
    file.length > 2048 ||
    !/(?:\.[\w-]{1,18}|(?:^|\/)(?:README|Makefile|Dockerfile|LICENSE))$/i.test(file)
  )
    return
  return fileHref(id, file, anchor)
}
