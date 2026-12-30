import { execFileSync, spawn } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  mkdirSync,
  readdirSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { childCount, requestDrain, requestStop } from '../server/release.ts'
import { busy, schema } from './snapshot.ts'

export type Site = {
  root: string
  home: string
  unit: string
  port: number
  publicOrigin?: string
  drill?: boolean
}
export async function freePort() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  server.close()
  if (!address || typeof address === 'string') throw Error('没有可用的本机端口')
  return address.port
}
export async function until(test: () => boolean | Promise<boolean>, label: string, count = 60) {
  for (let i = 0; i < count; i++) {
    if (await test()) return
    await sleep(250)
  }
  throw Error(label)
}
function isolated(base: string, home: string, port: number, folder: string) {
  const path = join(base, 'tools')
  mkdirSync(path, { mode: 0o700, recursive: true })
  if (!existsSync(join(path, 'git'))) symlinkSync('/usr/bin/git', join(path, 'git'))
  return {
    HOME: base,
    PATH: path,
    EGRI_NATIVE_HOME: home,
    EGRI_NATIVE_PORT: String(port),
    EGRI_DEVICE_PORT: '0',
    LANG: 'C.UTF-8',
  }
}
async function healthy(origin: string, folder: string) {
  const get = (route: string) =>
    fetch(origin + route, { signal: AbortSignal.timeout(2000), redirect: 'error', cache: 'no-store' })
  try {
    const health = await get('/health')
    if (!health.ok || !(await health.json()).ok) return false
    const head = await get('/')
    return head.ok && (await head.text()) === readFileSync(join(folder, 'dist/index.html'), 'utf8')
  } catch {
    return false
  }
}
// Run exactly the candidate entrypoint without loading the publisher's credentials,
// integrations, live database, or the host's configured agents.
export async function smoke(folder: string) {
  const base = mkdtempSync(join(tmpdir(), 'egri-smoke-'))
  try {
    const port = await freePort()
    const home = join(base, 'state')
    const child = spawn(process.execPath, ['server/native.ts'], {
      cwd: folder,
      stdio: 'ignore',
      env: isolated(base, home, port, folder),
    })
    const exited = once(child, 'exit')
    try {
      await until(() => {
        if (child.exitCode !== null || child.signalCode) throw Error('隔离启动失败')
        return healthy('http://127.0.0.1:' + port, folder)
      }, '隔离启动超时')
      return schema(home)
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM')
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
      try {
        await exited
      } finally {
        clearTimeout(timer)
      }
    }
  } finally {
    rmSync(base, { recursive: true })
  }
}

export function system(...args: string[]) {
  return execFileSync('systemctl', ['--user', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 60000,
  }).trim()
}
export function pid(site: Site) {
  const id = Number(system('show', site.unit, '-p', 'MainPID', '--value'))
  if (!Number.isSafeInteger(id) || id < 0 || id === 1) throw Error('无法识别服务进程')
  return id
}
export async function checkIdle(site: Site, folder: string, drain = false): Promise<number> {
  const id = pid(site)
  if (!id || realpathSync('/proc/' + id + '/cwd') !== realpathSync(folder))
    throw Error('运行中的版本与 current 不一致')
  const lock = realpathSync(join(site.home, 'runtime.lock'))
  const fd = '/proc/' + id + '/fd/'
  if (
    !readdirSync(fd).some((name) => {
      try {
        return realpathSync(fd + name) === lock
      } catch {
        return false
      }
    })
  )
    throw Error('运行中的数据目录与目标不一致')
  const counters = busy(site.home)
  const children = childCount(id)
  if (children && drain && !Object.keys(counters).length && existsSync(join(folder, 'release.json'))) {
    // Only the owner of the process pool can distinguish warm and active CLIs.
    // Recheck the same service, locks, DB and all remaining children afterwards.
    await requestDrain(site.home)
    if ((await checkIdle(site, folder)) !== id) throw Error('服务进程已变化')
    return id
  }
  if (children) counters.children = children
  if (Object.keys(counters).length)
    throw Error('有任务或待处理工作，未停止服务 ' + JSON.stringify(counters))
  return id
}
// Recovery of an already stopped unit needs a separate check. Never race
// systemd auto-restart or another process holding Egri's data directory.
export function checkOffline(site: Site) {
  const state = system('show', site.unit, '-p', 'ActiveState', '--value')
  if (!['inactive', 'failed'].includes(state) || pid(site)) throw Error('服务未完全停止')
  const file = join(site.home, 'runtime.lock')
  if (!existsSync(file)) throw Error('缺少运行目录锁')
  const lock = new DatabaseSync(file)
  try {
    lock.exec('BEGIN EXCLUSIVE')
    if (Object.keys(busy(site.home)).length) throw Error('存在待处理工作，需先核对')
  } finally {
    lock.close()
  }
  return 0
}
export async function ready(site: Site, folder: string) {
  await until(async () => {
    const id = pid(site)
    if (!id) return false
    try {
      if (realpathSync('/proc/' + id + '/cwd') !== realpathSync(folder)) return false
    } catch {
      return false
    }
    return (
      (await healthy('http://127.0.0.1:' + site.port, folder)) &&
      (!site.publicOrigin || (await healthy(site.publicOrigin, folder)))
    )
  }, '服务或入口健康检查失败')
}
export async function start(site: Site, folder: string) {
  if (site.drill) {
    const env = isolated(site.root, site.home, site.port, folder)
    execFileSync('systemd-run', [
      '--user',
      '--quiet',
      '--collect',
      '--unit=' + site.unit,
      '--property=WorkingDirectory=' + join(site.root, 'current'),
      '--property=RuntimeMaxSec=300',
      '--property=UMask=0077',
      '/usr/bin/env',
      '-i',
      ...Object.entries(env).map(([k, v]) => k + '=' + v),
      process.execPath,
      'server/native.ts',
    ])
  } else system('start', site.unit)
  await ready(site, folder)
}
export async function stop(site: Site, folder: string, id: number) {
  if ((await checkIdle(site, folder)) !== id) throw Error('服务进程已变化')
  if (!existsSync(join(folder, 'release.json'))) throw Error('缺少发布元数据')
  await requestStop(site.home)
  await until(() => pid(site) === 0, '服务未正常退出')
  if (site.drill)
    await until(() => !system('list-units', '--all', '--no-legend', site.unit), '隔离服务仍占用')
}
export function stopFailedUnit(site: Site) {
  if (pid(site)) throw Error('服务仍在运行')
  if (!site.drill) system('stop', site.unit)
}
export function disposeDrill(site: Site) {
  if (!site.drill || !/^egri-drill-[a-f0-9]+\.service$/.test(site.unit)) throw Error('非演练服务')
  if (pid(site)) system('stop', site.unit)
}
