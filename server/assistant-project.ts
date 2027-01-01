import { lstatSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { admissible } from './assistant-content.ts'
import { directRepository } from './runtime/repository.ts'
import type { SkillAction } from './assistant-skill-control.ts'
import {
  permitted,
  relativeFile,
  lines,
  excerpt,
  withRepository,
  workingText,
  workingPaths,
  type Register,
  type Context,
} from './assistant-project-source.ts'
import { projectName } from './assistant-paths.ts'
import { gitTools } from './assistant-project-git.ts'
import type { Security } from './assistant-security.ts'

const selection = {
  project: z.union([z.int().positive(), z.string().min(1).max(255)]).optional(),
  repository: relativeFile.refine((p) => !p.includes('/')).optional(),
}
export function projectTools(projects: Map<number, string>, signal: AbortSignal, security?: Security) {
  const tools: SkillAction[] = []
  const catalog = JSON.stringify([...projects].map(([id, root]) => [id, projectName(root)]))
  const register: Register = (name, description, fields, run) => {
    const params = z.strictObject(fields)
    const input = z.strictObject({ ...selection, ...fields })
    tools.push({
      schema: { name, description, inputSchema: z.toJSONSchema(input, { target: 'draft-7' }) },
      async call(raw) {
        const { project, repository, ...args } = z.object(selection).passthrough().parse(raw)
        // Names map only to live, registered projects. Ambiguous labels need the numeric ID.
        const matches =
          typeof project === 'string'
            ? [...projects.values()].filter((root) => projectName(root) === project)
            : []
        const base =
          typeof project === 'string'
            ? matches.length === 1
              ? matches[0]
              : undefined
            : project === undefined && projects.size === 1
              ? [...projects.values()][0]
              : projects.get(project ?? 0)
        if (
          project === undefined &&
          !base &&
          name === 'file_list' &&
          !Object.keys(args).length &&
          !repository
        )
          return catalog
        if (!base || !admissible(base)) throw Error('project unavailable')
        const root = repository ? join(base, repository) : base
        if (!admissible(root) || (repository && !directRepository(root)))
          throw Error('repository unavailable')
        let filtered = false
        try {
          signal.throwIfAborted()
          const result = await run(
            {
              root,
              signal,
              filtered: () => {
                filtered = true
              },
            },
            params.parse(args),
          )
          signal.throwIfAborted()
          if (!admissible(root)) throw Error('project unavailable')
          security?.log('project', filtered ? 'filtered' : 'allowed', root)
          return result || '当前可见范围内没有结果。'
        } catch (error) {
          security?.log('project', 'unavailable', root)
          throw error
        }
      },
    })
  }
  const folder = z.union([z.literal('.'), relativeFile]).optional()
  register(
    'file_list',
    '列目录，可选 path（默认项目根）。项目编号和名称：' + catalog,
    { path: folder },
    (c, a) => files(c, a.path),
  )
  register(
    'file_read',
    '读取工作文件，如 {"project":1,"path":"src/main.ts"}。必填相对 path，可选 start、end（从 1 起，含首尾）。',
    { path: relativeFile, ...lines },
    (c, a) => files(c, a.path, { read: a }),
  )
  register(
    'file_search',
    '按字面量搜索当前文件，必填 text，可选 path 限目录或文件，返回文件、行号和匹配行。',
    {
      text: z
        .string()
        .trim()
        .min(1)
        .max(256)
        .regex(/^[^\0\r\n]+$/),
      path: folder,
    },
    (c, a) => files(c, a.path, { text: a.text }),
  )
  gitTools(register)
  return tools
}

function hasGit(root: string) {
  return !!lstatSync(join(root, '.git'), { throwIfNoEntry: false })
}

async function files(
  c: Context,
  requested?: string,
  op?: { text?: string; read?: { start?: number; end?: number } },
) {
  const path = !requested || requested === '.' ? '' : requested
  const out: string[] = []
  let bytes = 0,
    candidates = 0,
    truncated = false
  const term = op?.text?.toLowerCase()
  function add(line: string) {
    bytes += line.length
    if (bytes > 512 * 1024 || out.length >= 5000) truncated = true
    else out.push(line)
  }
  async function inspect(p: string) {
    if (++candidates > 100000) throw Error('scope too large')
    const body = await workingText(c.root, p)
    if (body === undefined) {
      c.filtered()
      return
    }
    if (op?.read) {
      out.push(excerpt(body, op.read))
    } else if (term) {
      const rows = body.split('\n')
      for (let i = 0; i < rows.length && !truncated; i++)
        if (rows[i].toLowerCase().includes(term)) add(p + ':' + (i + 1) + ': ' + rows[i].slice(0, 2000))
    }
  }
  async function visit(prefix: string, target: string): Promise<void> {
    c.signal.throwIfAborted()
    const base = join(c.root, prefix)
    if (!admissible(base)) {
      c.filtered()
      return
    }
    if (hasGit(base)) {
      if (!directRepository(base)) {
        c.filtered()
        return
      }
      const paths = target ? [target] : []
      let names: string[]
      if (term) {
        const result = await withRepository(base, c.signal, (r) =>
          r.matches(
            '--no-textconv',
            '--threads=2',
            '--untracked',
            '--exclude-standard',
            '-I',
            '-i',
            '-F',
            '-l',
            '-z',
            '-e',
            op!.text!,
            '--',
            ...paths,
          ),
        )
        const matches = result.split('\0').filter(permitted)
        if (!matches.length) return
        const members = new Set(await workingPaths(base, result.length < 16000 ? matches : paths))
        names = matches.filter((p) => members.has(p))
      } else names = await workingPaths(base, paths)
      const children = new Set<string>()
      for (const p of names) {
        if (truncated) break
        if (!p) continue
        c.signal.throwIfAborted()
        if (!permitted(p)) {
          c.filtered()
          continue
        }
        if (op) {
          if (!op.read || p === target) await inspect(join(prefix, p))
        } else {
          const name = p.slice(target ? target.length + 1 : 0).split('/')[0]
          if (!name || children.has(name)) continue
          children.add(name)
          listEntry(join(base, target), name)
        }
      }

      return
    }
    if (target) {
      const [next, ...rest] = target.split('/')
      const p = join(prefix, next)
      const info = lstatSync(join(c.root, p), { throwIfNoEntry: false })
      if (info?.isDirectory()) await visit(p, rest.join('/'))
      else if (info?.isFile() && !rest.length && op) await inspect(p)
      return
    }
    if (op?.read) return
    const entries = await readdir(base, { withFileTypes: true })
    for (const e of entries) {
      c.signal.throwIfAborted()
      if (truncated) break
      if (!permitted(e.name)) {
        c.filtered()
        continue
      }
      if (!op) listEntry(base, e.name)
      else if (e.isDirectory()) await visit(join(prefix, e.name), '')
      else if (e.isFile()) await inspect(join(prefix, e.name))
    }
  }
  function listEntry(dir: string, name: string) {
    if (!admissible(dir)) return
    const full = join(dir, name)
    const stat = lstatSync(full, { throwIfNoEntry: false })
    if (stat?.isDirectory() && admissible(full)) add(name + (directRepository(full) ? '/ [Git]' : '/'))
    else if (stat?.isFile() && stat.nlink === 1) add(name)
    else c.filtered()
  }
  await visit('', path)
  if (truncated) out.push('仅展示部分结果，请缩小路径或搜索范围。')
  if (op?.read && !out.length) throw Error('file unavailable')
  return out.join('\n')
}
