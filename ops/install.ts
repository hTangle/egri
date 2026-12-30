import { execFileSync } from 'node:child_process'
import {
  appendFileSync,
  mkdirSync,
  lstatSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, basename } from 'node:path'
import { files as memoryFiles, verify as verifyMemory, type ModelFile } from '../server/memory-encoder.ts'
import { isDeepStrictEqual } from 'node:util'
import { randomUUID, createHash } from 'node:crypto'
import { busy, capacity, compatibleSchema, directory, snapshot, validName } from './snapshot.ts'
import {
  checkIdle,
  checkOffline,
  pid,
  ready,
  smoke,
  start,
  stop,
  stopFailedUnit,
  type Site,
} from './service.ts'

export type Release = { id: string; commit: string; parent: string; format: number; assets: string[] }
export function current(root: string) {
  const target = readlinkSync(join(root, 'current'))
  if (target !== 'releases/' + validName(basename(target))) throw Error('current 必须指向发布目录')
  return directory(join(root, target))
}
export function manifest(folder: string) {
  const files: string[] = []
  function collect(dir: string) {
    for (const entry of readdirSync(join(folder, dir), { withFileTypes: true })) {
      if (!dir && ['node_modules', 'release.sha256'].includes(entry.name)) continue
      const f = join(dir, validName(entry.name))
      if (entry.isDirectory()) collect(f)
      else if (entry.isFile()) files.push(f)
      else throw Error('发布物含非普通文件')
    }
  }
  collect('')
  return files
    .sort()
    .map(
      (f) =>
        createHash('sha256')
          .update(readFileSync(join(folder, f)))
          .digest('hex') +
        '  ' +
        f +
        '\n',
    )
    .join('')
}
export function verify(folder: string) {
  return readRelease(folder, false)
}
function readRelease(folder: string, assetsOnly: boolean) {
  const text = readFileSync(join(folder, 'release.sha256'), 'utf8')
  const name = basename(folder)
  if (text !== manifest(folder)) throw Error('发布清单校验失败 ' + name)
  directory(join(folder, 'node_modules'))
  const r: Release = JSON.parse(readFileSync(join(folder, 'release.json'), 'utf8'))
  // A verified parent may predate a package rename. Follow those links only
  // for lazy assets, never as candidates for activation or rollback.
  const id = name.replace(/-drill$/, '')
  const prefix = assetsOnly ? /^[a-z][a-z0-9-]{0,31}-[a-f0-9]{12}$/ : /^egri-[a-f0-9]{12}$/
  if (
    r.id !== name ||
    r.format !== 1 ||
    !/^[a-f0-9]{40}$/.test(r.commit) ||
    !prefix.test(id) ||
    !id.endsWith('-' + r.commit.slice(0, 12))
  )
    throw Error('不支持的版本元数据')
  return r
}
// A long-lived tab may lazily open a panel several releases later.
// Only inherit assets explicitly produced by each build, never its whole dist.
export function retainAssets(root: string, before: Release, folder: string) {
  let source = before
  const limit = 12
  for (let depth = 0; depth < limit; depth++) {
    const src = directory(join(root, 'releases', validName(source.id)))
    for (const file of source.assets) {
      const path = join('dist/assets', validName(file))
      if (!existsSync(join(folder, path))) cpSync(join(src, path), join(folder, path))
    }
    if (!source.parent || depth + 1 === limit) break
    const parent = join(root, 'releases', validName(source.parent))
    if (!existsSync(parent)) break
    source = readRelease(directory(parent), true)
  }
}
// npm records the application's own name twice in v3 locks. Keep every
// dependency field, including transitive names and integrity hashes, in the comparison.
export function canReuseModules(previous: string, next: string): boolean {
  if (previous === next) return true
  const before = JSON.parse(previous)
  const after = JSON.parse(next)
  for (const lock of [before, after]) {
    if (
      lock?.lockfileVersion !== 3 ||
      typeof lock.name !== 'string' ||
      !lock.name ||
      lock.packages?.['']?.name !== lock.name
    )
      return false
  }
  // An integrity-pinned tarball can change registry without changing any bytes.
  for (const lock of [before, after]) {
    delete lock.packages[''].license
    for (const p of Object.values(lock.packages) as { integrity?: string; resolved?: string }[]) {
      if (/^sha512-[A-Za-z0-9+/]{86}==$/.test(p.integrity ?? '') && typeof p.resolved === 'string')
        p.resolved = p.resolved.replace(
          /^https:\/\/registry\.npmmirror\.com\//,
          'https://registry.npmjs.org/',
        )
    }
  }
  before.name = after.name
  before.packages[''].name = after.name
  return isDeepStrictEqual(before, after)
}
// Keep the optional local index available across releases without copying
// workspace data, downloading files, or trusting an unverified previous model.
export function retainEncoder(previous: string, candidate: string) {
  const path = 'data/bge-small-zh-v1.5'
  const from = join(previous, path)
  const to = join(candidate, path)
  const included = existsSync(to)
  if (!included && !existsSync(from)) return
  const dir = included ? to : from
  const names = Object.keys(memoryFiles) as ModelFile[]
  const assets = names.map((name) => {
    const source = join(dir, name)
    const info = lstatSync(source)
    if (!info.isFile() || info.size > 64 * 1024 * 1024) throw Error('无效的本地记忆模型文件')
    return verifyMemory(name, readFileSync(source))
  })
  if (included) return
  mkdirSync(to, { recursive: true, mode: 0o700 })
  names.forEach((name, index) => writeFileSync(join(to, name), assets[index], { mode: 0o600, flag: 'wx' }))
}

export async function prepare(site: Site, bundle: string, commit: string) {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw Error('无效版本')
  const old = current(site.root)
  const before = verify(old)
  const id = 'egri-' + commit.slice(0, 12) + (site.drill ? '-drill' : '')
  const parent = directory(join(site.root, 'releases'))
  const dest = join(parent, id)
  if (existsSync(dest)) {
    if (verify(dest).commit !== commit) throw Error('候选版本冲突')
    return dest
  }
  capacity(site.root, 1536 * 1024 * 1024)
  const folder = mkdtempSync(join(parent, '.preparing-'))
  try {
    cpSync(bundle, folder, { recursive: true })
    retainEncoder(old, folder)
    const lock = 'package-lock.json'
    if (canReuseModules(readFileSync(join(old, lock), 'utf8'), readFileSync(join(folder, lock), 'utf8'))) {
      execFileSync('cp', ['--reflink=auto', '-a', join(old, 'node_modules'), folder])
    } else {
      execFileSync('npm', ['ci', '--omit=dev', '--no-fund', '--no-audit'], {
        cwd: folder,
        // The encoder explicitly uses the bundled CPU runtime. Optional GPU downloads
        // would introduce a second package source during installation.
        env: { ...process.env, ONNXRUNTIME_NODE_INSTALL: 'skip' },
        stdio: 'ignore',
        timeout: 300000,
      })
    }
    const assets = readdirSync(join(folder, 'dist/assets'))
    const release: Release = { id, commit, parent: before.id, format: 1, assets }
    retainAssets(site.root, before, folder)
    writeFileSync(join(folder, 'release.json'), JSON.stringify(release))
    writeFileSync(join(folder, 'release.sha256'), manifest(folder))
    renameSync(folder, dest)
    verify(dest)
    return dest
  } finally {
    if (existsSync(folder)) rmSync(folder, { recursive: true })
  }
}
function point(root: string, folder: string) {
  const temp = join(root, '.switch-' + randomUUID())
  symlinkSync('releases/' + validName(basename(folder)), temp)
  try {
    renameSync(temp, join(root, 'current'))
  } finally {
    if (existsSync(temp)) rmSync(temp)
  }
}
export function log(site: Site, event: string, details: Record<string, string>) {
  const line = JSON.stringify({ at: new Date().toISOString(), event, ...details })
  appendFileSync(join(site.root, 'release.log'), line + '\n', { mode: 0o600 })
  console.log(line)
}

export async function activate(site: Site, next: string, action: 'deploy' | 'rollback') {
  const { root, home } = site
  const old = current(root)
  const before = verify(old)
  const after = verify(next)
  if (next === old) {
    await ready(site, old)
    console.log('当前版本已生效', after.id)
    return
  }
  if (action === 'rollback' && before.parent !== after.id) throw Error('回滚目标不是该版本的上一个发布')
  if (action === 'deploy' && after.parent !== before.id) throw Error('候选基线已变化，请重新构建')
  const pair = { from: before.id, to: after.id }
  const offline = action === 'rollback' && !pid(site)
  const guard = (drain = false) => (offline ? checkOffline(site) : checkIdle(site, old, drain))
  const id = await guard(true)
  if (!offline) await ready(site, old)
  // Never run an unreviewed schema migration against live data.
  if (before.format !== after.format || !compatibleSchema(await smoke(old), await smoke(next), action))
    throw Error('版本数据库结构不兼容，需要单独迁移方案')
  if ((await guard()) !== id) throw Error('服务进程已变化')
  const backup = await snapshot(root, home, before.id)
  log(site, 'prepared', { ...pair, backup, action })
  if (current(root) !== old) throw Error('发布过程中 current 已变化')
  verify(next)
  if (offline) checkOffline(site)
  else await stop(site, old, id)
  try {
    if (Object.keys(busy(home)).length) throw Error('停止交界处出现新工作')
    point(root, next)
    await start(site, next)
  } catch (error) {
    if (current(root) === next) {
      const live = pid(site)
      if (live) await stop(site, next, live)
      else stopFailedUnit(site)
      point(root, old)
    }
    if (!offline) await start(site, old)
    log(site, 'reverted', { ...pair, backup })
    throw error
  }
  log(site, action, { ...pair, backup })
}
