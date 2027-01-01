import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { admissible, publicName, readSnapshot, safeContent, textFileName } from './assistant-content.ts'
import { directRepository, gitRead, visiblePath } from './runtime/repository.ts'
import { localView, reader } from './runtime/review-git.ts'
export const permitted = (path: string) => visiblePath(path) && publicName(path) && textFileName(path)
export const relativeFile = z.string().refine(permitted)
export const lines = { start: z.int().positive().optional(), end: z.int().positive().optional() }

export function excerpt(text: string, range: { start?: number; end?: number }) {
  const start = range.start ?? 1
  if (range.end && range.end < start) throw Error('invalid range')
  return text
    .split('\n')
    .slice(start - 1, range.end)
    .map((s, i) => start + i + ': ' + s)
    .join('\n')
}

// A short-lived view of Git's database is for fixed commands only. Never pass
// its path or the repository to the model-controlled shell.
export async function withRepository(
  root: string,
  signal: AbortSignal,
  run: (r: ReturnType<typeof reader>) => Promise<string>,
) {
  if (!directRepository(root) || !admissible(root)) throw Error('repository unavailable')
  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'egri-read-')))
  try {
    const view = join(tmp, 'git')
    await localView(root, view)
    const result = await run(reader(view, root, signal))
    if (!directRepository(root) || !admissible(root)) throw Error('repository changed')
    return result
  } finally {
    await rm(tmp, { force: true, recursive: true })
  }
}

export type Context = {
  root: string
  signal: AbortSignal
  filtered: () => void
}
export type Register = <S extends z.ZodRawShape>(
  name: string,
  description: string,
  fields: S,
  run: (c: Context, args: z.output<z.ZodObject<S>>) => Promise<string>,
) => void

export async function workingText(root: string, path: string) {
  const parent = dirname(join(root, path))
  if (!permitted(path) || !admissible(parent)) return
  const body = await readSnapshot(join(root, path)).catch(() => undefined)
  if (body !== undefined && (await safeContent(body)) && admissible(parent)) return body
}

// Use the same fixed membership query as the sanitized Bash view, including
// per-repository exclusions. User-configured filters never process file bytes.
export async function workingPaths(root: string, paths: string[], untrackedOnly = false) {
  const list = await gitRead(
    root,
    [
      'ls-files',
      '-z',
      ...(untrackedOnly ? [] : ['--cached']),
      '--others',
      '--exclude-standard',
      '--',
      ...paths,
    ],
    32 * 1024 * 1024,
  )
  return list.split('\0').filter(Boolean)
}
