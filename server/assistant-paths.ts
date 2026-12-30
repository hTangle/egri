import { homedir } from 'node:os'
import { basename, dirname } from 'node:path'

// Only use the last project component. A home directory is never a project label.
export function projectName(root: string) {
  return !basename(root) ||
    root === homedir() ||
    /\/(?:home|Users)$/i.test(dirname(root)) ||
    root === '/root'
    ? '工作目录'
    : basename(root)
}

// A preview is irrevocable. Stop showing text as soon as an absolute path
// could be starting, even if the directory or user name is in the next delta.
export function pathInPreview(text: string) {
  return /(?:file|vscode):|(?:^|[^\w./-])(?:[a-z]:|~)?[\\/]|%2f|\$(?:HOME|EGRI_)/i.test(text)
}

const hidden = '〔本地路径已隐藏〕'
const local =
  /(?:file:\/\/|vscode:\/\/file\/|(?<!\w)[a-z]:[\\/]|\\\\[^\s\\/]+[\\/]|\$(?:HOME\b|\{HOME\})|~(?=\/)|\/(?:Users|home|root|Volumes|private|tmp|var\/(?:folders|tmp)|mnt|workspace|workspaces|data\d+\/home)(?=[/\\]|$|[^\w.-]))[^\s"'<>`()\[\]，。；！？、：）】]*/giu
const link = /(!?)\[([^\[\]\n]*)\]\(([^)\n]+)\)/g
const boundary = /^(?:$|[^\p{L}\p{N}_.-])/u

// Match configured paths literally, including spaces and shell metacharacters.
// Keep repository-relative references, line numbers and ordinary web links.
export function hideLocalPaths(text: string, roots: readonly string[] = []) {
  if (!/[\\/~%$]/.test(text)) return text
  text = text.replace(/\$\{?EGRI_(PROJECT|SKILL)_(\d+)\}?/g, (_match, type, index) => {
    const root = type === 'PROJECT' && roots[Number(index) - 1]
    return root ? projectName(root) : hidden
  })
  const projects = [...new Set(roots)]
    .filter((r) => r.startsWith('/') && r !== '/')
    .sort((a, b) => b.length - a.length)
  function mask(value: string) {
    let result = value
    for (const root of projects) {
      if (!result.includes(root)) continue
      const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      result = result.replace(
        new RegExp('(?<![\\w./-])(?:(?:file://(?:localhost)?|vscode://file))?' + escaped, 'g'),
        (match, at: number) => (boundary.test(result.slice(at + match.length)) ? projectName(root) : match),
      )
    }
    result = result.replace(local, (match, at: number) =>
      at && /[\w./-]/.test(result[at - 1]) && match.startsWith('/') ? match : hidden,
    )
    return result
  }
  function redact(value: string) {
    // Decode only for inspection and preserve percent-encoding on unrelated URLs.
    return mask(
      value
        .replace(/[\u200b-\u200f\ufeff]/g, '')
        .replace(/[^\s"'<>`()\[\]，。；！？、：）】]+/g, (token) => {
          if (!token.includes('%')) return token
          const decoded = token.replace(/(?:%[\da-f]{2})+/gi, (bytes) => {
            try {
              return decodeURIComponent(bytes)
            } catch {
              return bytes
            }
          })
          const safe = mask(decoded)
          return safe === decoded ? token : safe
        }),
    )
  }
  return redact(
    text.replace(link, (raw, _image, label, target) => {
      const ref = redact(target)
      if (ref === target) return raw
      const title = redact(label)
      return !title || title === ref ? ref : title + '（' + ref + '）'
    }),
  )
}
