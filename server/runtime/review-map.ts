import { unquoteGitPatchPath } from './git-patch-path.ts'

// Index the already redacted view. Keep the full patch beside it. A hidden line
// may have lost its +/- prefix, so in that case defer to the full hunk instead
// of inventing source line numbers.
export function mapChanges(text: string, name: string, allowed: ReadonlySet<string>) {
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  const sections: string[] = []
  const ranges: string[] = []
  let offset = 1
  for (let start = 0, end = 0; start < lines.length; start = end) {
    end = start + 1
    while (end < lines.length && !lines[end].startsWith('diff --git ')) end++
    let path = '',
      inHunk = false,
      old = 0,
      current = 0
    const changes: string[] = []
    for (let i = start + 1; i < end; i++) {
      const line = lines[i]
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
      if (hunk) {
        old = Number(hunk[1])
        current = Number(hunk[2])
        inHunk = true
        changes.push(line)
      } else if (!inHunk) {
        if (/^(---|\+\+\+) /.test(line)) {
          const file = unquoteGitPatchPath(line.slice(4).split('\t')[0])
          if (/^[ab]\//.test(file) && allowed.has(file.slice(2))) path = file.slice(2)
        } else if (!line.startsWith('index ')) changes.push(line)
      } else if (line.startsWith('+')) changes.push('+' + current++ + ' ' + line.slice(1))
      else if (line.startsWith('-')) changes.push('-' + old++ + ' ' + line.slice(1))
      else if (line.startsWith(' ')) {
        old++
        current++
      } else if (line.startsWith('\\')) changes.push(line)
      else {
        // Preserve every visible line in this hunk, but stop numbering it.
        changes.push(line)
        while (i + 1 < end && !lines[i + 1].startsWith('@@ ')) changes.push(lines[++i])
      }
    }
    const label = path || lines[start]
    const section = path && inHunk ? ['## ' + path, ...changes] : lines.slice(start, end)
    sections.push(section.join('\n'))
    ranges.push([label, offset, section.length, start + 1, end - start].join('\t'))
    offset += section.length
  }
  return { path: name.replace(/\.patch$/, '.changes'), text: sections.join('\n'), ranges }
}
