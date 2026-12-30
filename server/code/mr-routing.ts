import { obj } from '../runtime/protocol.ts'
import { readableName } from '../runtime/review-files.ts'
import { shareableText } from '../runtime/steps.ts'
import { pinLabel, reviewPin, type MergeRequest, type ReviewPin } from './merge-request.ts'

const count = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined

// Some provider responses have null line counts and a zero summary even for
// non-empty patches. Check both sides of each hunk before counting it.
function patchCounts(patch: string) {
  let old = 0,
    next = 0,
    added = 0,
    removed = 0,
    hunks = 0
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@')) {
      if (old || next) return
      const match = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line)
      if (!match) return
      old = Number(match[1] ?? 1)
      next = Number(match[2] ?? 1)
      hunks++
    } else if (hunks && line && !line.startsWith('\\')) {
      if (line[0] === '+') {
        added++
        next--
      } else if (line[0] === '-') {
        removed++
        old--
      } else if (line[0] === ' ') {
        old--
        next--
      } else return
      if (old < 0 || next < 0) return
    }
  }
  if (hunks && !old && !next) return { added, removed, hunks }
}

function safePath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    path.length <= 240 &&
    readableName(path) &&
    !/[<>]/.test(path) &&
    shareableText('MR', path)
  )
}

function describeFile(pin: ReviewPin, raw: unknown) {
  const f = obj(raw)
  if ((f.FromCommit && f.FromCommit !== pin.base) || (f.ToCommit && f.ToCommit !== pin.head)) return
  if (!safePath(f.Path) || (f.FromPath && !safePath(f.FromPath)) || (f.ToPath && !safePath(f.ToPath)))
    return
  const change =
    typeof f.ChangeType === 'string' && /^(added|modified|deleted|renamed|copied)$/.test(f.ChangeType)
      ? f.ChangeType
      : undefined
  const from =
    typeof f.FromPath === 'string' && f.FromPath && f.FromPath !== f.Path ? f.FromPath : undefined
  const metadata = { path: f.Path, change, from }
  if (f.IsBinary) return { ...metadata, binary: true }
  if (f.TooLarge || f.Truncated) return metadata
  const stats = typeof f.RawPatch === 'string' && f.RawPatch ? patchCounts(f.RawPatch) : undefined
  if (stats) return { ...metadata, ...stats }
  const added = count(f.LinesInserted),
    removed = count(f.LinesDeleted)
  if (added !== undefined && removed !== undefined && !(f.RawPatch && added + removed === 0))
    return { ...metadata, added, removed }
  return metadata
}

// Only the short, untrusted summary goes to the selector. The approval digest
// and subsequent review still use the validated pin and original user input.
export function routingMaterial(mr: MergeRequest, data: unknown) {
  const pin = reviewPin(mr, data)
  const { files, merge_request } = obj(data)
  const list: unknown[] = Array.isArray(files) ? files : []
  const reported = count(obj(merge_request).ChangesCount)
  const totalFiles =
    reported !== undefined || list.length ? Math.max(reported ?? 0, list.length) : undefined
  type File = NonNullable<ReturnType<typeof describeFile>>
  const first = new Map<string, File>()
  const others: File[] = []
  let added = 0,
    removed = 0,
    countedFiles = 0
  for (const raw of list) {
    const file = describeFile(pin, raw)
    if (!file) continue
    if ('added' in file && 'removed' in file) {
      added += file.added
      removed += file.removed
      countedFiles++
    }
    const folder = file.path.slice(0, file.path.lastIndexOf('/') + 1)
    if (!first.has(folder)) first.set(folder, file)
    else others.push(file)
  }
  // Bound prompt size, not the number of agents. Sample distinct directories
  // first so a large folder cannot crowd out the rest of a change.
  const sample: File[] = []
  let remaining = 2048
  for (const file of [...first.values(), ...others]) {
    const size = JSON.stringify(file).length + 1
    if (size > remaining) continue
    remaining -= size
    sample.push(file)
  }
  return {
    pin,
    summary: {
      mr: pinLabel(pin),
      title: pin.title,
      totalFiles,
      countedFiles,
      ...(countedFiles ? { added, removed } : {}),
      omittedFiles: totalFiles === undefined ? undefined : totalFiles - sample.length,
      files: sample,
    },
  }
}
