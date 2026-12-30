import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { ensure, Problem } from '../hub.ts'
import { pictureBytes, projectImage, prototypeFile, type RemoteFiles } from '../../shared.ts'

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
    await gitRoot(directory)
    if (kind === 'git') {
      const [head, index, working] = await Promise.all([
        gitRead(directory, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() =>
          gitRead(directory, ['symbolic-ref', '--short', 'HEAD']),
        ),
        stats(directory, true),
        stats(directory, false),
      ])
      return { text: '# branch.head ' + head.trim(), diffs: [...index, ...working] }
    }
    ensure(visiblePath(path), '该路径不可预览', 403)
    ensure(
      (await stats(directory, !!staged)).some((row) => row.path === path),
      '差异已改变，请刷新',
      409,
    )
    return {
      text: await gitRead(directory, [...diffArgs, ...(staged ? ['--cached'] : []), '--', path], maxText),
    }
  } catch (e) {
    if (e instanceof Problem) throw e
    throw new Problem('无法读取该目录或文件，请检查是否已移动或无权访问', 409)
  }
}
