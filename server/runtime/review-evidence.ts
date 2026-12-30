import { unquoteGitPatchPath } from './git-patch-path.ts'

// Map the source-side hunk header directly to the pinned tree. Never use
// patch text as a filesystem argument or trust a path outside the Git list.
export function reviewLocations(patch: string, allowed: ReadonlySet<string>) {
  const lines: [string, number, number][] = []
  let header = false,
    file = ''
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      file = ''
      header = true
    } else if (header && line.startsWith('+++ ')) {
      header = false
      const path = unquoteGitPatchPath(line.slice(4).split('\t')[0])
      if (path.startsWith('b/') && allowed.has(path.slice(2))) file = path.slice(2)
    } else if (file && line.startsWith('@@ ')) {
      const range = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line)
      if (range && range[1] !== '0' && range[2] !== '0')
        lines.push([file, Number(range[1]), Number(range[2] ?? 1)])
    }
  }
  return lines
}
