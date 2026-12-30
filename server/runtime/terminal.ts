import type { TimeoutSettings } from '../../timeouts.ts'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { ensure } from '../hub.ts'
import { hash } from '../store.ts'
import type { Runtime } from './manager.ts'

const size = z.strictObject({
  cols: z.number().int().min(2).max(600),
  rows: z.number().int().min(1).max(300),
})
const shell = ['/bin/bash', '--noprofile', '--norc', '-i']
const macProfile = `(version 1)
(deny default)
(import "dyld-support.sb")
(allow process-fork process-exec file-map-executable sysctl-read)
(allow signal (target children))
(allow file-read-metadata)
(allow file-read* (subpath "/bin") (subpath "/usr/bin") (subpath "/usr/lib") (subpath "/usr/share")
 (subpath "/System") (subpath "/Library/Apple") (literal "/private/etc/passwd") (literal "/private/etc/group"))
(allow file-read* file-write* (subpath (param "ROOT")) (literal "/dev/null") (literal "/dev/tty") (literal "/dev/stdout") (literal "/dev/stderr"))
(allow file-ioctl (regex #"^/dev/tty"))
(allow file-read* (literal "/dev/random") (literal "/dev/urandom"))`

export function launchTerminal(cwd: string, cols: number, rows: number) {
  const python = '/usr/bin/python3'
  ensure(existsSync(python) && existsSync(shell[0]), '设备缺少 Python 3 或 Bash', 409)
  const helper = readFileSync(new URL('./pty.py', import.meta.url), 'utf8')
  const pump = [python, '-I', '-S', '-u', '-c', helper, String(cols), String(rows)]
  const env = {
    BASH_SILENCE_DEPRECATION_WARNING: '1',
    TERM: 'xterm-256color',
    LANG: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8',
    PATH: '/usr/bin:/bin',
    HOME: cwd,
    HISTFILE: '/dev/null',
    PS1: '\\w $ ',
    PWD: cwd,
  }
  const sandbox = '/usr/bin/sandbox-exec'
  if (process.platform === 'darwin' && existsSync(sandbox))
    return spawn(python, [...pump.slice(1), sandbox, '-D', 'ROOT=' + cwd, '-p', macProfile, ...shell], {
      cwd,
      env,
    })
  const bwrap = ['/usr/bin/bwrap', '/usr/local/bin/bwrap', join(homedir(), '.local/bin/bwrap')].find((p) =>
    existsSync(p),
  )
  ensure(process.platform === 'linux' && bwrap, '终端需要可用的系统沙箱，已停止启动', 409)
  const readonly = [
    '/usr',
    '/bin',
    '/lib',
    '/lib64',
    '/etc/passwd',
    '/etc/group',
    '/etc/terminfo',
    '/etc/localtime',
  ]
  return spawn(
    bwrap,
    [
      '--die-with-parent',
      '--unshare-all',
      '--cap-drop',
      'ALL',
      ...readonly.filter((p) => existsSync(p)).flatMap((p) => ['--ro-bind', p, p]),
      '--dev',
      '/dev',
      '--proc',
      '/proc',
      '--tmpfs',
      '/tmp',
      '--bind',
      cwd,
      cwd,
      '--chdir',
      cwd,
      '--',
      ...pump,
      ...shell,
    ],
    { cwd, env },
  )
}

// A ping keeps the connection alive. Only terminal input renews the input deadline.
export function terminalClock(settings: TimeoutSettings) {
  const started = Date.now()
  let last = started
  let alive = started
  return (event?: object | 'ping') => {
    const now = Date.now()
    ensure(now - alive < settings.disconnectSeconds * 1000, '终端连接超时', 403)
    ensure(now - last < settings.terminalIdleMinutes * 60000, '终端长时间无输入', 403)
    ensure(
      !settings.terminalMaxMinutes || now - started < settings.terminalMaxMinutes * 60000,
      '终端授权已到期',
      403,
    )
    if (!event) return
    alive = now
    if (event !== 'ping' && 'data' in event) last = now
  }
}

export function registerTerminals(
  app: FastifyInstance,
  runtime: Runtime,
  allowed: (req: FastifyRequest) => void,
  guardFor: (digest: string) => () => void,
) {
  const active = new Map<
    string,
    { digest: string; id: string; input: (v: object | 'ping') => void; stop: () => void }
  >()
  const digest = (req: FastifyRequest) => hash(req.cookies.egri_native ?? '')
  app.post('/api/runtime/terminal', async (req, res) => {
    allowed(req)
    const { id, cols, rows } = size
      .extend({ id: z.string().uuid(), confirm: z.literal(true) })
      .parse(req.body)
    const owner = digest(req)
    const grant = await runtime.terminal(id, guardFor(owner))
    const ticket = randomUUID()
    const stream = new PassThrough({ highWaterMark: 256 * 1024 })
    try {
      grant.check()
      if (res.raw.destroyed) {
        grant.release()
        return
      }
      const child = launchTerminal(grant.directory, cols, rows)
      const checkTime = terminalClock(grant.timeouts)
      const check = (event?: object | 'ping') => {
        grant.check()
        checkTime(event)
      }
      function stop() {
        if (!active.delete(ticket)) return
        clearInterval(watch)
        child.stdin.end()
        const force = setTimeout(() => child.kill('SIGKILL'), 1200)
        force.unref()
        child.once('close', () => clearTimeout(force))
        child.stdout.unpipe(stream)
        stream.end()
      }
      const watch = setInterval(() => {
        try {
          check()
        } catch {
          stop()
        }
      }, 2000)
      active.set(ticket, {
        id,
        digest: owner,
        stop,
        input(v) {
          check(v)
          if (v === 'ping') return
          ensure(child.stdin.writable && child.stdin.writableLength < 65536, '终端繁忙', 409)
          child.stdin.write(JSON.stringify(v) + '\n')
        },
      })
      child.on('error', stop)
      child.stdin.on('error', stop)
      child.stderr.resume()
      child.stdout.pipe(stream, { end: false })
      child.once('close', () => {
        stop()
        grant.release()
      })
      res.raw.once('close', stop)
      stream.once('close', stop)
      return res
        .header('X-Egri-Terminal', ticket)
        .header('Content-Type', 'application/octet-stream')
        .header('X-Accel-Buffering', 'no')
        .send(stream)
    } catch (err) {
      grant.release()
      throw err
    }
  })
  app.post('/api/runtime/terminal/input', async (req) => {
    allowed(req)
    const { id, ticket, event } = z
      .strictObject({
        id: z.string().uuid(),
        ticket: z.string().uuid(),
        event: z.union([
          size,
          z.strictObject({ data: z.string().max(16384) }),
          z.literal('close'),
          z.literal('ping'),
        ]),
      })
      .parse(req.body)
    const session = active.get(ticket)
    ensure(session && session.id === id && session.digest === digest(req), '终端已关闭或授权已失效', 403)
    if (event === 'close') session.stop()
    else session.input(event)
    return { ok: true }
  })
  app.addHook('preClose', async () => {
    for (const t of active.values()) t.stop()
  })
}
