import { execFile } from 'node:child_process'
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, sep } from 'node:path'
import { promisify } from 'node:util'
import { ensure, Problem } from '../hub.ts'
import { Records } from '../store.ts'
import type { Store } from '../store.ts'

type Picker = () => Promise<string | undefined>

// The Mac picker accepts no arguments from the browser.
async function chooseFolder() {
  const script = [
    'try',
    'return POSIX path of (choose folder with prompt "选择允许编程助手访问的项目目录")',
    'on error number -128',
    'return ""',
    'end try',
  ].join('\n')
  try {
    const { stdout } = await promisify(execFile)('/usr/bin/osascript', ['-e', script], {
      timeout: 120000,
      maxBuffer: 16384,
    })
    return stdout.replace(/\n$/, '') || undefined
  } catch {
    throw new Problem('未能打开本机文件夹选择器，或选择已超时。也可启动时传入项目路径。', 502)
  }
}

export function projectPath(path: string, root: string, home: string) {
  let dir: string
  try {
    dir = realpathSync(path)
    if (!statSync(dir).isDirectory()) throw Error()
  } catch {
    throw new Problem('项目目录不存在或不可访问')
  }
  ensure(
    dir !== dirname(dir) &&
      [home, root].every(
        (base) => dir !== base && !base.startsWith(dir + sep) && !dir.startsWith(base + sep),
      ),
    '请选择独立项目，不能使用系统根目录、工作台或运行数据所在目录及其上级目录',
  )
  return dir
}

export function localProjects(
  store: Store,
  root: string,
  home: string,
  initial: string[],
  restore: boolean,
  pick: Picker | undefined = process.platform === 'darwin' ? chooseFolder : undefined,
  allowInput = false,
) {
  const saved = new Records<{ id: string }>(store.db, 'chosen_projects')
  const roots = [...new Set(initial.map((p) => projectPath(p, root, home)))]
  const startup = new Set(roots)
  if (restore)
    for (const { id } of saved.all()) {
      try {
        // Never follow a replacement symlink on restart.
        if (projectPath(id, root, home) === id && !roots.includes(id)) roots.push(id)
      } catch {
        // An external drive can be temporarily offline.
      }
    }
  function remember(directory: string) {
    if (roots.includes(directory)) return { directory }
    saved.put({ id: directory })
    roots.push(directory)
    return { directory }
  }
  // Explicit startup roots stay closed to paths supplied over HTTP.
  function addProject(input: string) {
    const path = input.startsWith('~/') ? join(homedir(), input.slice(2)) : input
    ensure(isAbsolute(path) && !/[\x00-\x1f\x7f]/.test(path), '请输入设备上的绝对路径，或以 ~/ 开头')
    const directory = projectPath(path, root, home)
    const user = realpathSync(homedir())
    const protectedPaths = [
      '/etc',
      '/dev',
      '/proc',
      '/sys',
      ...[
        '.ssh',
        '.gnupg',
        '.aws',
        '.codex',
        '.claude',
        '.config',
        '.local/opt/egri',
        '.local/state/egri-proxy',
      ].map((name) => join(user, name)),
    ]
    ensure(
      directory !== user &&
        !user.startsWith(directory + sep) &&
        !protectedPaths.some((p) => directory === p || directory.startsWith(p + sep)),
      '请选择独立项目，不能使用主目录、系统或凭据目录',
      403,
    )
    try {
      accessSync(directory, constants.R_OK | constants.X_OK)
    } catch {
      throw new Problem('当前服务账号无权读取此目录', 403)
    }
    return remember(directory)
  }
  let choosing = false
  const chooseProject =
    pick &&
    (async (authorize: () => void) => {
      ensure(!choosing, '本机正在选择文件夹，请先完成上一次选择', 409)
      choosing = true
      try {
        const result = await pick()
        authorize()
        if (!result) return {}
        return remember(projectPath(result, root, home))
      } finally {
        choosing = false
      }
    })
  // Removal only unregisters a directory. Keep native history and files intact.
  const removableProjects = () => roots.filter((path) => !startup.has(path))
  function removeProject(directory: string) {
    const index = roots.indexOf(directory)
    ensure(index >= 0 && !startup.has(directory) && saved.get(directory), '项目已移除或由启动配置指定', 409)
    saved.delete(directory)
    roots.splice(index, 1)
  }
  return {
    roots,
    chooseProject,
    addProject: restore && allowInput ? addProject : undefined,
    removableProjects,
    removeProject,
  }
}
