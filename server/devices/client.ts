import { nativeHome } from '../identity.ts'
import { spawn } from 'node:child_process'
import { connect, type Socket } from 'node:net'
import {
  existsSync,
  readFileSync,
  writeFileSync,
  realpathSync,
  watch,
  renameSync,
  lstatSync,
  rmSync,
} from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { installed, discover, type LocalProject } from './discover.ts'
import {
  codeFor,
  deviceName,
  digest,
  frames,
  greeting,
  heartbeat,
  identity,
  permit,
  proof,
  token,
  verified,
  version,
  type Identity,
} from './protocol.ts'

const home = realpathSync(nativeHome(process.env))
const profile = join(home, 'device-client.json')
type Profile = {
  host: string
  port: number
  name: string
  projects: LocalProject[]
  key: Identity
  center?: string
  seed: string
}
function save(p: Profile) {
  const tmp = profile + '.' + token()
  try {
    writeFileSync(tmp, JSON.stringify(p), { mode: 0o600, flag: 'wx', flush: true })
    renameSync(tmp, profile)
  } finally {
    if (existsSync(tmp)) rmSync(tmp)
  }
}
function connection(p: Profile, signal: AbortSignal) {
  return new Promise<'stop' | 'retry'>((finish) => {
    const ssh = spawn(
      '/usr/bin/ssh',
      [
        '-T',
        '-o',
        'GSSAPIDelegateCredentials=no',
        '-o',
        'PermitLocalCommand=no',
        '-o',
        'RemoteCommand=none',
        '-o',
        'ForwardAgent=no',
        '-o',
        'ForwardX11=no',
        '-o',
        'BatchMode=yes',
        '-o',
        'StrictHostKeyChecking=yes',
        '-o',
        'ClearAllForwardings=yes',
        '-o',
        'ControlMaster=no',
        '-o',
        'ControlPath=none',
        '-o',
        'ConnectTimeout=10',
        '-o',
        'ServerAliveInterval=10',
        '-o',
        'ServerAliveCountMax=3',
        '-W',
        '127.0.0.1:' + p.port,
        p.host,
      ],
      { stdio: ['pipe', 'pipe', 'ignore'] },
    )
    let done = false,
      retry = true
    const send = (data: object) => ssh.stdin.write(JSON.stringify(data) + '\n')
    const close = (reason?: string) => {
      if (done) return
      if (reason) {
        retry = false
        console.error(reason)
      }
      done = true
      ssh.kill()
    }
    const abort = () => close()
    signal.addEventListener('abort', abort, { once: true })
    let timer = setTimeout(() => close(), 20000)
    const timeout = (ms: number) => {
      clearTimeout(timer)
      timer = setTimeout(() => close(), ms)
    }
    let beat: NodeJS.Timeout | undefined, refresh: NodeJS.Timeout | undefined
    let watcher: ReturnType<typeof watch> | undefined
    let local: Socket | undefined
    ssh.once('error', () => close('无法启动 SSH'))
    ssh.stdin.on('error', () => close())
    ssh.once('close', () => {
      done = true
      signal.removeEventListener('abort', abort)
      watcher?.close()
      local?.destroy()
      clearTimeout(timer)
      clearTimeout(refresh)
      clearInterval(beat)
      finish(retry ? 'retry' : 'stop')
    })
    const challenge = token()
    const peer = digest(p.key.public)
    let nonce = '',
      server = ''
    frames(
      ssh.stdout,
      (raw) => {
        if (done) return
        if (!nonce) {
          const g = greeting.parse(raw)
          if (p.center && g.key !== p.center) return close('中心身份已变化，请先核对服务器')
          nonce = g.nonce
          server = g.key
          const meta = {
            name: p.name,
            os: process.platform,
            agents: installed(),
            projects: p.center ? [] : p.projects.map(({ id, name, access }) => ({ id, name, access })),
          }
          const auth = { type: 'hello', v: version, key: p.key.public, challenge, pair: !p.center, meta }
          send({ ...auth, signature: proof(p.key, [nonce, auth]) })
          if (!p.center) {
            for (const project of p.projects) console.log(project.id.slice(0, 6), project.path)
            console.log(
              '在中心「运行设备」核对指纹并输入配对码',
              codeFor(nonce, p.key.public),
              '指纹',
              peer.slice(0, 16),
            )
            timeout(185000)
          }
          return
        }
        const type = (raw as { type?: string })?.type
        if (type === 'denied') return close('配对已拒绝、设备已撤销或目录不合法')
        if (beat) {
          if (type === 'revoke') {
            local?.end(JSON.stringify(raw) + '\n')
            local = undefined
            return
          }
          if (type === 'call' || type === 'unsubscribe') {
            if (!local || local.destroyed) return close('本机工作台未开启跨设备连接')
            if (local.writableLength > 4000000) return close()
            local.write(JSON.stringify(raw) + '\n')
            return
          }
          if (type !== 'ack') return close('未知响应，已停止同步')
          timeout(heartbeat * 3)
          return
        }
        const { signature, ...grant } = permit.parse(raw)
        if (
          !verified(server, [challenge, nonce, peer, grant], signature) ||
          grant.ids.some((id) => !p.projects.some((proj) => proj.id === id))
        )
          return close('无法验证中心授权')
        if (!p.center) {
          p.center = server
          save(p)
        }
        let previous = ''
        const publish = (pulse: boolean) => {
          if (done) return
          try {
            const { projects, sessions } = discover(home, p.seed, p.projects, grant.ids)
            const visible = projects.map((d) => d.id).filter((id) => grant.ids.includes(id))
            const v = { type: 'index', revision: grant.revision, visible, sessions }
            const json = JSON.stringify(v)
            if (json.length > 2500000 || sessions.length > 5000)
              return close('会话目录过大，请缩小项目范围')
            if (previous !== json) {
              send(v)
              previous = json
            } else if (pulse) send({ type: 'ping', revision: grant.revision })
          } catch {
            close()
          }
        }
        const advanced = p.projects.some((proj) => proj.access)
        if (advanced) {
          const socket = (local = connect(join(home, 'device.sock')))
          socket.on('error', () => close('请启动或升级 Mac 上的工作台后重连'))
          socket.once('close', () => {
            if (!done && local === socket) close()
          })
          socket.write(JSON.stringify({ challenge, nonce, grant: raw }) + '\n')
          frames(
            socket,
            (data) => {
              if (done || local !== socket) return
              if ((data as { payload: { kind: string } }).payload.kind === 'accepted') publish(false)
              if (ssh.stdin.writableLength > 4000000) return close()
              send(data as object)
            },
            () => close(),
          )
        }
        watcher = watch(home, (_, file) => {
          if (file && !/^egri\.sqlite(?:-wal)?$/.test(String(file))) return
          if (!refresh)
            refresh = setTimeout(() => {
              refresh = undefined
              publish(false)
            }, 350)
        })
        watcher.on('error', () => watcher?.close())
        timeout(heartbeat * 3)
        beat = setInterval(() => publish(true), heartbeat)
        publish(true)
        if (!done)
          console.log(
            advanced
              ? '已连接，按项目开放正文或默认审批执行。按 Ctrl+C 断开。'
              : '已连接，仅共享所选项目的会话目录。按 Ctrl+C 断开。',
          )
      },
      () => close('设备协议或版本不兼容，已停止'),
    )
  })
}
async function main() {
  const {
    positionals: [action],
    values,
  } = parseArgs({
    allowPositionals: true,
    options: {
      host: { type: 'string' },
      port: { type: 'string' },
      name: { type: 'string' },
      project: { type: 'string', multiple: true },
      view: { type: 'string', multiple: true },
      execute: { type: 'string', multiple: true },
    },
  })
  if (action === 'projects') {
    const { projects } = discover(home, '')
    for (const p of projects) console.log(p.name, p.path)
    return
  }
  if (!['pair', 'connect', 'forget'].includes(action || ''))
    throw Error('请使用 projects、pair、connect 或 forget')
  const lock = new DatabaseSync(join(home, 'device-client.lock'))
  try {
    lock.exec('BEGIN EXCLUSIVE')
    if (action === 'forget') {
      if (existsSync(profile)) {
        const { unlinkSync } = await import('node:fs')
        unlinkSync(profile)
      }
      console.log('本机配对信息已移除，请同时在中心撤销设备。')
      return
    }
    let p: Profile
    if (action === 'pair') {
      if (existsSync(profile)) throw Error('已有设备身份，请用 connect 重连，或确认撤销后运行 forget')
      const host = values.host || '',
        port = Number(values.port ?? 43279)
      const seed = token()
      const paths = new Map<string, LocalProject['access']>()
      for (const scope of ['project', 'view', 'execute'] as const) {
        for (const item of values[scope] ?? []) {
          const path = realpathSync(item)
          if (paths.has(path)) throw Error('同一项目只能选择一种授权方式')
          paths.set(path, scope === 'project' ? undefined : scope)
        }
      }
      const projects = discover(home, seed).projects.filter((v) => paths.has(v.path))
      for (const project of projects) project.access = paths.get(project.path)
      if (projects.some((p) => p.access) && !existsSync(join(home, 'device.sock')))
        throw Error('请先启动新版 Mac 原生工作台')
      if (!projects.length || projects.length !== paths.size || projects.length > 100)
        throw Error('请使用 --project 选择本地已登记的项目，先用 projects 查看')
      p = { host, port, seed, projects, key: identity(), name: deviceName.parse(values.name || 'Mac') }
    } else {
      if (!existsSync(profile)) throw Error('尚未配对，请先运行 pair')
      const file = lstatSync(profile)
      if (!file.isFile() || file.mode & 0o077) throw Error('设备身份文件不是仅本人可读的普通文件')
      p = JSON.parse(readFileSync(profile, 'utf8'))
      if (!p.center) throw Error('缺少中心身份，请重新配对')
    }
    if (
      typeof p.host !== 'string' ||
      !/^[\w.][\w.-]*@[\w][\w.-]*$/.test(p.host) ||
      !Number.isInteger(p.port) ||
      p.port < 1024 ||
      p.port > 65535
    )
      throw Error('请提供 --host user@host 和有效端口')
    const stop = new AbortController()
    for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => stop.abort())
    let wait = 1000
    while (!stop.signal.aborted) {
      const began = Date.now()
      const next = await connection(p, stop.signal)
      if (stop.signal.aborted) return
      if (next === 'stop' || !p.center) {
        if (next === 'retry') console.error('配对连接未完成或已过期。请检查 SSH 登录、中心端口后重新配对。')
        process.exitCode = 1
        return
      }
      if (Date.now() - began > 30000) wait = 1000
      console.log('连接断开，等待重连。请确认 SSH 登录有效。')
      await delay(wait, undefined, { signal: stop.signal }).catch(() => {})
      wait = Math.min(30000, wait * 2)
    }
  } finally {
    lock.close()
  }
}
main().catch((e) => {
  console.error(e instanceof Error ? e.message : '连接失败')
  process.exitCode = 1
})
