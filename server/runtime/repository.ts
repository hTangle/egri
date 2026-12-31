import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { constants, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { ensure, Problem } from '../hub.ts'
import {
  pictureBytes,
  projectImage,
  prototypeFile,
  type RemoteFiles,
  type RepoStatus,
} from '../../shared.ts'

const run = promisify(execFile)
const maxText = 512 * 1024
const hidden =
  /^(?:\.|node_modules$|vendor$|dist$|build$|coverage$|target$|__pycache__$|secrets?(?:[._-]|$)|credentials?(?:[._-]|$)|id_(?:rsa|ed25519)|private[-_]?key|auth\.json$)/i
const excluded = /\.(?:key|pem|p12|pfx|der|crt|jks|kdbx|keystore|sqlite3?|db|env|cer|mobileprovision)$/i

export function visiblePath(path: string) {
  return (
    path.length > 0 &&
    path.length <= 2048 &&
    !/[\\\x00-\x1f\x7f\uFFFD]/.test(path) &&
    !excluded.test(path) &&
    path.split('/').every((p) => p && !hidden.test(p))
  )
}

export function textContent(bytes: Buffer) {
  ensure(!bytes.includes(0), '不支持预览二进制内容', 415)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new Problem('仅支持 UTF-8 文本', 415)
  }
}

// Commands are chosen by Egri. Do not inherit a different repository, credential
// helper, pager, user config or process environment from the development shell.
export async function gitRead(directory: string, args: string[], limit = 4 * 1024 * 1024) {
  try {
    const { stdout } = await run(
      'git',
      [
        '--no-pager',
        '--literal-pathspecs',
        '--no-replace-objects',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.quotePath=false',
        ...args,
      ],
      {
        cwd: directory,
        timeout: 10000,
        maxBuffer: limit,
        encoding: 'buffer',
        env: {
          PATH: process.env.PATH,
          LC_ALL: 'C',
          GIT_ALLOW_PROTOCOL: '',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_TERMINAL_PROMPT: '0',
          GIT_NO_LAZY_FETCH: '1',
          GIT_OPTIONAL_LOCKS: '0',
        },
      },
    )
    return args.includes('-z') ? stdout.toString('utf8') : textContent(stdout)
  } catch (e) {
    if (e instanceof Problem) throw e
    if (args[0] === 'grep' && (e as { code?: number }).code === 1) return ''
    if ((e as NodeJS.ErrnoException).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
      throw new Problem('结果过大，请缩小查看范围', 413)
    if (args[0] === 'checkout' || args[0] === 'worktree') {
      const error = String((e as { stderr?: Buffer }).stderr)
      if (/locked|\.lock|File exists/i.test(error))
        throw new Problem('Git 锁被占用，请检查其他 Git 操作', 409)
      if (/already (?:checked out|used)|in use/i.test(error))
        throw new Problem('目标分支已由其他工作树使用', 409)
      throw new Problem('Git 操作未确认，请重新检查工作区状态、冲突和权限', 409)
    }
    throw new Problem('Git 读取失败，请检查项目目录、提交记录与本机 Git', 409)
  }
}

export async function gitRoot(directory: string) {
  const root = await gitRead(directory, ['rev-parse', '--show-toplevel'])
  ensure(root.replace(/\r?\n$/, '') === directory, '请注册并选择 Git 仓库根目录', 409)
}

async function workPath(directory: string, path: string) {
  ensure(path === '.' || visiblePath(path), '仅可查看项目内的普通文件', 403)
  const target = path === '.' ? directory : join(directory, path)
  const resolved = await realpath(target).catch(() => undefined)
  ensure(resolved === target, '路径不可用，请勿选择符号链接或已移动文件', 403)
  return target
}

export function legacyDocument(path: string) {
  return (
    path.startsWith('docs/') &&
    (/\.(?:md|markdown)$/i.test(path) || prototypeFile(path) || projectImage(path)) &&
    visiblePath(path)
  )
}

export function previewDirectory(directory: string, path: string) {
  ensure(visiblePath(path), '仅可监听项目内的普通文件', 403)
  return workPath(directory, dirname(path))
}

// Old links lack a session. Check the exact relative path in registered
// projects without reading their contents or following links.
export async function hasDocument(directory: string, path: string) {
  try {
    const info = await lstat(await workPath(directory, path))
    return info.isFile() && info.nlink === 1
  } catch {
    return false
  }
}

async function file(directory: string, path: string, previous?: string) {
  const target = await workPath(directory, path)
  const h = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await h.stat({ bigint: true })
    ensure(info.isFile() && info.nlink === 1n, '仅支持普通文件', 403)
    const image = projectImage(path)
    const limit = image ? pictureBytes : prototypeFile(path) ? 4 * 1024 * 1024 : maxText
    ensure(
      info.size <= limit,
      '文件超过 ' + (limit === maxText ? '512 KiB' : limit / 1024 / 1024 + ' MiB') + '，无法在线预览',
      413,
    )
    // An editor can atomically replace the file or rewrite the same number of bytes.
    const version = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('-')
    if (version === previous) return { version }
    const size = Number(info.size)
    const bytes = Buffer.alloc(size)
    const { bytesRead } = await h.read(bytes)
    const latest = await h.stat({ bigint: true })
    ensure(bytesRead === size && latest.ctimeNs === info.ctimeNs, '文件发生变化，请刷新', 409)
    if (image) {
      const mime = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
        ? 'png'
        : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
          ? 'jpeg'
          : bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP'
            ? 'webp'
            : /^GIF8[79]a/.test(bytes.toString('latin1', 0, 6))
              ? 'gif'
              : undefined
      ensure(mime, '不支持该图片格式或文件已损坏', 415)
      return { image: 'data:image/' + mime + ';base64,' + bytes.toString('base64'), version }
    }
    return { text: textContent(bytes), ...(previous !== undefined ? { version } : {}) }
  } finally {
    await h.close()
  }
}

type Query = {
  repository?: string
  kind: 'file' | 'directory' | 'git' | 'diff'
  path: string
  staged?: boolean
  version?: string
}
const diffArgs = [
  'diff',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--no-renames',
  '--ignore-submodules=all',
]
async function stats(directory: string, staged: boolean) {
  const raw = await gitRead(directory, [
    ...diffArgs,
    ...(staged ? ['--cached'] : []),
    '--numstat',
    '-z',
    '--',
  ])
  return raw.split('\0').flatMap((row) => {
    const [added, removed, path] = row.split('\t')
    return path && visiblePath(path) && row === added + '\t' + removed + '\t' + path
      ? [{ path, staged, added, removed }]
      : []
  })
}

// Do not let an in-flight request follow a directory replacement or symlink.
export function repositoryIdentity(directory: string) {
  if (realpathSync(directory) !== directory) throw Error('项目已变化')
  return [directory, join(directory, '.git')]
    .map((path) => {
      const entry = lstatSync(path, { bigint: true })
      if (entry.isSymbolicLink()) throw Error('项目已变化')
      return entry.dev + ':' + entry.ino
    })
    .join('/')
}

export function directRepository(path: string) {
  try {
    return (
      visiblePath(basename(path)) &&
      realpathSync(path) === path &&
      lstatSync(join(path, '.git')).isDirectory()
    )
  } catch {
    return false
  }
}

// A linked checkout may only point to an ordinary repository in this same workspace.
// Verify Git's back-reference too. Never use this broader view for code sharing.
function worktreePointer(file: string, prefix = '') {
  const entry = lstatSync(file)
  if (!entry.isFile() || entry.nlink !== 1 || entry.size > 8192) throw Error('Invalid Git pointer')
  const line = readFileSync(file, 'utf8').replace(/\r?\n$/, '')
  const path = line.slice(prefix.length)
  // Git's relative pointers may start with "../". Don't normalize away a symlink before "..".
  const relative = path.replace(/^(?:\.\.\/)+/, '')
  if (
    !line.startsWith(prefix) ||
    !path ||
    /[\r\n\0]/.test(path) ||
    (relative !== '..' && relative.split('/').includes('..'))
  )
    throw Error('Invalid Git pointer')
  return resolve(dirname(file), path)
}

function checkoutIdentity(dir: string) {
  try {
    if (!visiblePath(basename(dir))) return
    const id = repositoryIdentity(dir)
    const marker = join(dir, '.git')
    if (lstatSync(marker).isDirectory()) return id
    const admin = worktreePointer(marker, 'gitdir: ')
    const main = dirname(dirname(dirname(admin)))
    const root = dirname(dir)
    const common = join(main, '.git')
    if (
      (main !== root && (dirname(main) !== root || !directRepository(main))) ||
      dirname(admin) !== join(common, 'worktrees') ||
      realpathSync(admin) !== admin ||
      worktreePointer(join(admin, 'commondir')) !== common ||
      worktreePointer(join(admin, 'gitdir')) !== marker
    )
      return
    const stat = lstatSync(admin, { bigint: true })
    return [id, repositoryIdentity(main), admin, stat.dev, stat.ino].join(':')
  } catch {
    return
  }
}

async function childrenMatching(directory: string, eligible: (child: string) => unknown) {
  return (await readdir(directory, { withFileTypes: true }))
    .filter((d) => d.isDirectory())
    .map((d) => join(directory, d.name))
    .filter(eligible)
    .sort()
}

export function childRepositories(directory: string) {
  return childrenMatching(directory, directRepository)
}

function childTarget(directory: string, name: string) {
  ensure(visiblePath(name) && !name.includes('/'), '仅可查看项目内的普通文件', 403)
  const target = join(directory, name)
  ensure(checkoutIdentity(target), '请注册并选择 Git 仓库根目录', 403)
  return target
}

async function inRepository<T>(dir: string, child: boolean, read: () => Promise<T>) {
  const identify = child ? checkoutIdentity : repositoryIdentity
  const identity = identify(dir)
  ensure(identity, '请注册并选择 Git 仓库根目录', 403)
  await gitRoot(dir)
  const result = await read()
  ensure(identity === identify(dir), '差异已改变，请刷新', 409)
  return result
}

async function repositoryStatus(dir: string, child = false) {
  return inRepository(dir, child, async () => {
    const [head, index, working] = await Promise.all([
      gitRead(dir, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() =>
        gitRead(dir, ['symbolic-ref', '--short', 'HEAD']),
      ),
      stats(dir, true),
      stats(dir, false),
    ])
    return { branch: head.trim(), diffs: [...index, ...working] }
  })
}

// Only inspect direct repositories and their linked checkouts. Never promote them to execution or sharing roots.
async function workspaceStatus(directory: string): Promise<RemoteFiles> {
  const children = await childrenMatching(directory, checkoutIdentity)
  const marker = await lstat(join(directory, '.git')).catch(() => undefined)
  // Ignore an empty marker left by another tool. A damaged parent must not hide healthy children.
  const hasRoot =
    marker &&
    (!marker.isDirectory() ||
      (await readdir(join(directory, '.git')).then(
        (entries) => entries.length > 0,
        () => true,
      )))
  if (!children.length) {
    if (!hasRoot) {
      const ancestor = await gitRead(directory, ['rev-parse', '--show-toplevel']).catch(() => '')
      ensure(!ancestor, '请注册并选择 Git 仓库根目录', 409)
      return { repositories: [], diffs: [] }
    }
    const root = await repositoryStatus(directory)
    return { text: '# branch.head ' + root.branch, diffs: root.diffs }
  }
  const dirs = hasRoot ? [directory, ...children] : children
  const repositories: RepoStatus[] = []
  const diffs: NonNullable<RemoteFiles['diffs']> = []
  for (let start = 0; start < dirs.length; start += 3) {
    const batch = dirs.slice(start, start + 3)
    const results = await Promise.allSettled(batch.map((dir) => repositoryStatus(dir, dir !== directory)))
    for (const [i, result] of results.entries()) {
      const name = batch[i] === directory ? '.' : basename(batch[i])
      if (result.status === 'rejected') {
        repositories.push({ name, unavailable: true, changes: 0 })
        continue
      }
      const r = result.value
      repositories.push({ name, branch: r.branch, changes: r.diffs.length })
      for (const row of r.diffs) diffs.push(name === '.' ? row : { ...row, repository: name })
    }
  }
  return { repositories, diffs }
}

export async function inspectFiles(directory: string, query: Query): Promise<RemoteFiles> {
  const { kind, path, staged } = query
  try {
    if (kind === 'file') return await file(directory, path, query.version)
    if (kind === 'directory') {
      const target = await workPath(directory, path)
      const list = await readdir(target, { withFileTypes: true })
      const entries = list
        .filter((e) => (e.isDirectory() || e.isFile()) && visiblePath(e.name))
        .map((e) => ({ name: e.name, type: e.isDirectory() ? 'directory' : 'file' }))
        .sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name))
      ensure(entries.length <= 5000, '该目录条目过多，暂不支持浏览', 413)
      return { entries }
    }
    if (kind === 'git') return await workspaceStatus(directory)
    const target = query.repository ? childTarget(directory, query.repository) : directory
    return await inRepository(target, !!query.repository, async () => {
      ensure(visiblePath(path), '该路径不可预览', 403)
      ensure(
        (await stats(target, !!staged)).some((row) => row.path === path),
        '差异已改变，请刷新',
        409,
      )
      return {
        text: await gitRead(target, [...diffArgs, ...(staged ? ['--cached'] : []), '--', path], maxText),
      }
    })
  } catch (e) {
    if (e instanceof Problem) throw e
    throw new Problem('无法读取该目录或文件，请检查是否已移动或无权访问', 409)
  }
}
