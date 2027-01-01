import { createPatch } from 'diff'
import { lstatSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { admissible, safeContent } from './assistant-content.ts'
import {
  excerpt,
  lines,
  relativeFile,
  withRepository,
  workingText,
  workingPaths,
  type Context,
  type Register,
} from './assistant-project-source.ts'
import { textContent } from './runtime/repository.ts'
import type { ReviewReader } from './runtime/review-git.ts'

const ref = z
  .string()
  .max(160)
  .regex(/^[\p{L}\p{N}_][\p{L}\p{N}_/.-]*(?:~[0-9]{1,5}|\^[12]?)?$/u)
  .refine((s) => !s.includes('..') && !s.includes('//') && !s.includes('/.'))
const format = '--format=%h %cs %s'

async function commit(r: ReviewReader, name = 'HEAD') {
  const sha = (await r.git('rev-parse', '--verify', '--end-of-options', name + '^{commit}')).trim()
  if (!/^[0-9a-f]{40}$/.test(sha)) throw Error('unknown commit')
  return sha
}

function allowed(c: Context, p: string) {
  if (!relativeFile.safeParse(p).success) {
    c.filtered()
    return false
  }
  // Historical files can be absent on disk, but a live local veto still wins.
  let dir = c.root
  for (const part of p.split('/').slice(0, -1)) {
    dir = join(dir, part)
    if (!lstatSync(dir, { throwIfNoEntry: false })) break
    if (!admissible(dir)) {
      c.filtered()
      return false
    }
  }
  const entry = lstatSync(join(c.root, p), { throwIfNoEntry: false })
  if (entry && (!entry.isFile() || entry.nlink !== 1)) {
    c.filtered()
    return false
  }
  return true
}

async function blob(r: ReviewReader, sha: string | undefined, path: string) {
  const markers = ['.egri-private']
  for (let dir = dirname(path); dir !== '.'; dir = dirname(dir)) markers.push(join(dir, '.egri-private'))
  const rows = (
    sha
      ? await r.git('ls-tree', '-l', '-z', sha, '--', path, ...markers)
      : await r.git('ls-files', '--stage', '-z', '--', path, ...markers)
  )
    .split('\0')
    .filter(Boolean)
  if (!rows.length) return
  const [meta, file] = rows[0].split('\t')
  const match = /^100(?:644|755) (?:blob )?([0-9a-f]{40}) +(\d+)$/.exec(meta)
  if (!match || rows.length !== 1 || file !== path || (!sha && match[2] !== '0'))
    throw Error('protected file')
  const id = match[1]
  const size = Number(sha ? match[2] : await r.git('cat-file', '-s', id))
  if (!Number.isSafeInteger(size) || size < 0 || size > 1024 * 1024) throw Error('file too large')
  const [buf] = await r.objects([id])
  const text = textContent(buf)
  if (buf.length !== size || !(await safeContent(text))) throw Error('protected file')
  return text
}

function names(c: Context, raw: string) {
  return raw
    .split('\0')
    .filter((p) => p && allowed(c, p))
    .join('\n')
}

export function gitTools(register: Register) {
  const optionalPath = relativeFile.optional()
  register(
    'git_status',
    '当前分支和工作区状态，XY 为暂存、未暂存，?? 未跟踪。可选 path。',
    { path: optionalPath },
    (c, a) =>
      withRepository(c.root, c.signal, async (r) => {
        const raw = await r.git(
          'status',
          '--porcelain=v1',
          '--branch',
          '--no-renames',
          '--ignore-submodules=all',
          '--untracked-files=no',
          '-z',
          '--',
          ...(a.path ? [a.path] : []),
        )
        const [branch, ...changes] = raw.split('\0')
        for (const path of await workingPaths(c.root, a.path ? [a.path] : [], true))
          changes.push('?? ' + path)
        return [branch, ...changes.filter((s) => s && allowed(c, s.slice(3)))].join('\n')
      }),
  )
  register('git_branch', '列本机分支及远端跟踪分支，不联网。', {}, (c) =>
    withRepository(c.root, c.signal, (r) =>
      r.git(
        'for-each-ref',
        '--format=%(HEAD) %(refname) %(objectname:short)',
        'refs/heads',
        'refs/remotes',
      ),
    ),
  )
  register(
    'git_log',
    '提交历史，可选 ref（默认 HEAD）、path、limit（默认 20，最多 100）、skip。',
    {
      ref: ref.optional(),
      path: optionalPath,
      limit: z.int().min(1).max(100).optional(),
      skip: z.int().min(0).max(100000).optional(),
    },
    (c, a) =>
      withRepository(c.root, c.signal, async (r) => {
        if (a.path && !allowed(c, a.path)) throw Error('unavailable')
        return r.git(
          'log',
          '--no-show-signature',
          format,
          '-n',
          String(a.limit ?? 20),
          '--skip=' + String(a.skip ?? 0),
          await commit(r, a.ref),
          '--',
          ...(a.path ? [a.path] : []),
        )
      }),
  )
  register(
    'git_show',
    '提交摘要和变更文件，提供 path 则读该版本文件。可选 ref（默认 HEAD）、start、end。',
    { ref: ref.optional(), path: optionalPath, ...lines },
    (c, a) =>
      withRepository(c.root, c.signal, async (r) => {
        const sha = await commit(r, a.ref)
        if (a.path) {
          if (!allowed(c, a.path)) throw Error('unavailable')
          const body = await blob(r, sha, a.path)
          if (body === undefined || !allowed(c, a.path)) throw Error('unavailable')
          return excerpt(body, a)
        }
        const summary = await r.git('log', '-1', '--no-show-signature', format, sha, '--')
        return (
          summary +
          names(
            c,
            await r.git(
              'diff-tree',
              '--root',
              '-r',
              '-m',
              '--no-commit-id',
              '--no-renames',
              '--name-only',
              '-z',
              sha,
              '--',
            ),
          )
        )
      }),
  )
  register(
    'git_diff',
    '默认看未暂存改动，staged=true 看暂存，或传 from、to 比较提交。省略 path 列文件，指定 path 看补丁。',
    {
      path: optionalPath,
      staged: z.boolean().optional(),
      from: ref.optional(),
      to: ref.optional(),
    },
    (c, a) =>
      withRepository(c.root, c.signal, async (r) => {
        if (!!a.from !== !!a.to || (a.staged && a.from)) throw Error('ambiguous diff')
        const from = a.from ? await commit(r, a.from) : a.staged ? await commit(r) : undefined
        const to = a.to ? await commit(r, a.to) : undefined
        const path = a.path
        if (!path)
          return names(
            c,
            await r.git(
              'diff',
              '--no-ext-diff',
              '--no-textconv',
              '--no-renames',
              '--ignore-submodules=all',
              '--name-only',
              '-z',
              ...(a.staged ? ['--cached'] : from && to ? [from, to] : []),
              '--',
            ),
          )
        if (!allowed(c, path)) throw Error('unavailable')
        const left = await blob(r, from, path)
        let right: string | undefined
        if (to || a.staged) right = await blob(r, to, path)
        else {
          if (left === undefined) throw Error('not tracked')
          if (lstatSync(join(c.root, path), { throwIfNoEntry: false })) {
            right = await workingText(c.root, path)
            if (right === undefined) throw Error('protected file')
          }
        }
        if (!allowed(c, path)) throw Error('unavailable')
        if (left === right) return ''
        // Generate the patch from the exact screened bytes, never re-open the worktree after scanning.
        const result = createPatch(
          path,
          left ?? '',
          right ?? '',
          from ?? 'index',
          to ?? (a.staged ? 'index' : 'worktree'),
          { timeout: 1000 },
        )
        return result ?? '差异过大，建议分别查看文件。'
      }),
  )
  register(
    'git_blame',
    '逐行定位提交，必填 path，可选 ref、start、end，单次最多 200 行。',
    { path: relativeFile, ref: ref.optional(), ...lines },
    (c, a) =>
      withRepository(c.root, c.signal, async (r) => {
        if (!allowed(c, a.path)) throw Error('unavailable')
        const sha = await commit(r, a.ref)
        const body = await blob(r, sha, a.path)
        if (!body) throw Error('unavailable')
        const start = a.start ?? 1
        const rows = body.replace(/\n$/, '').split('\n')
        const end = Math.min(rows.length, start + 199, a.end ?? Infinity)
        if (end < start) throw Error('invalid range')
        const raw = await r.git(
          'blame',
          '--no-textconv',
          '--line-porcelain',
          '-L',
          start + ',' + end,
          sha,
          '--',
          a.path,
        )
        const ids = raw.split('\n').filter((s) => /^[a-f0-9]{40} \d+ \d+/.test(s))
        if (ids.length !== end - start + 1 || !allowed(c, a.path)) throw Error('unavailable')
        return ids.map((s, i) => s.slice(0, 12) + ' ' + (i + start) + ': ' + rows[i + start - 1]).join('\n')
      }),
  )
}
