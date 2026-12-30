import { randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { ensure } from '../hub.ts'
import { Records } from '../store.ts'
import { inspectFiles, gitRoot, gitRead } from './repository.ts'

type Tree = { id: string; root: string; head: string; inode: string }
function identity(dir: string) {
  const s = lstatSync(dir)
  ensure(s.isDirectory() && realpathSync(dir) === dir, '工作树路径已变化', 409)
  return [s.dev, s.ino].join('-')
}
const head = (dir: string) => gitRead(dir, ['rev-parse', '--verify', 'HEAD']).then((x) => x.trim())
const dirty = async (dir: string) =>
  !!(await gitRead(dir, [
    'status',
    '--porcelain=v1',
    '--untracked-files=normal',
    '--ignored=matching',
    '--ignore-submodules=none',
    '-z',
  ]))
async function writable(dir: string) {
  await gitRoot(dir)
  const keys = await gitRead(dir, ['config', '--name-only', '--list', '-z'])
  ensure(
    !keys
      .split('\0')
      .some((k) =>
        /^(filter\.|core\.(worktree|sparsecheckout)|submodule\.|extensions\.worktreeconfig)/i.test(k),
      ),
    '含自定义过滤器、子模块或特殊工作树配置，请在本机操作',
    409,
  )
}
export async function workspace(
  db: DatabaseSync,
  root: string,
  op: 'branches' | 'switchBranch' | 'addTree' | 'removeTree',
  input: { revision?: string; value?: string },
  guard: (path: string) => void,
) {
  const trees = new Records<Tree>(db, 'runtime_worktrees')
  const run = (...args: string[]) => gitRead(root, args)
  const stamp = identity(root)
  await writable(root)
  const revision = await head(root)
  const branches = (await run('for-each-ref', '--format=%(refname:strip=2)', 'refs/heads/'))
    .split('\n')
    .filter(Boolean)
  const owned = trees.all().filter((t) => t.root === root)
  const branch = (await run('rev-parse', '--abbrev-ref', 'HEAD')).trim()
  if (op === 'branches')
    return {
      revision,
      branch,
      branches,
      trees: owned.map((t) => t.id),
      dirty: !!(await run('status', '--porcelain=v1', '--untracked-files=normal', '-z')),
    }
  const verify = async () => {
    ensure(
      revision === input.revision && revision === (await head(root)) && identity(root) === stamp,
      '目录或提交已变化，请刷新',
      409,
    )
    guard(root)
  }
  if (op === 'removeTree') {
    const tree = owned.find((t) => t.id === input.value)
    ensure(tree && tree.inode === identity(tree.id), '仅可清理工作台创建且未替换的工作树', 409)
    await writable(tree.id)
    const common = async (dir: string) =>
      realpathSync(resolve(dir, (await gitRead(dir, ['rev-parse', '--git-common-dir'])).trim()))
    ensure(
      (await common(root)) === (await common(tree.id)) &&
        (await head(tree.id)) === tree.head &&
        !(await dirty(tree.id)),
      '工作树归属、提交或文件有变化，无法清理',
      409,
    )
    await verify()
    guard(tree.id)
    ensure(tree.inode === identity(tree.id), '路径已改变', 409)
    await run('worktree', 'remove', '--', tree.id)
    trees.delete(tree.id)
    return { ok: true }
  }
  if (op === 'switchBranch') {
    const name = input.value
    ensure(
      name && branches.includes(name) && !name.startsWith('-') && name !== 'HEAD',
      '仅支持现有本地分支',
      409,
    )
    ensure(
      !(await run('status', '--porcelain=v1', '--untracked-files=normal', '-z')),
      '请先处理未提交文件和未跟踪文件',
      409,
    )
    await verify()
    // Git 2.20 predates switch. The trailing separator explicitly selects a revision, never a path.
    await run('checkout', '--no-overwrite-ignore', name, '--')
    ensure(
      (await run('symbolic-ref', '--short', 'HEAD')).trim() === name,
      '分支切换未确认，请检查本机 Git',
      409,
    )
    return { ok: true }
  }
  const id = join(dirname(root), 'egri-worktree-' + randomUUID())
  await verify()
  guard(id)
  await run('worktree', 'add', '--detach', '--', id, revision)
  trees.put({ id, root, head: revision, inode: identity(id) })
  return { directory: id }
}

// Each request is one finite operation. Never run a user-supplied shell string.
export async function consoleRead(directory: string, line: string) {
  const cmd = line.trim()
  if (cmd === 'pwd') return directory
  if (cmd === 'ls' || cmd.startsWith('ls '))
    return (await inspectFiles(directory, { kind: 'directory', path: cmd.slice(3).trim() || '.' })).entries
      ?.map((e) => e.name + (e.type === 'directory' ? '/' : ''))
      .join('\n')
  if (cmd.startsWith('cat '))
    return (await inspectFiles(directory, { kind: 'file', path: cmd.slice(4).trim() })).text
  const args = new Map([
    ['git status', ['status', '--short', '--branch']],
    ['git log', ['log', '-20', '--oneline', '--no-show-signature']],
    ['git diff', ['diff', '--no-ext-diff', '--no-textconv', '--stat']],
  ]).get(cmd)
  ensure(args, '仅支持 pwd、ls、cat、git status、git log 和 git diff（统计）', 400)
  await gitRoot(directory)
  return gitRead(directory, args, 128 * 1024)
}
