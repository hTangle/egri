import { timeoutDefaults } from '../../timeouts.ts'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { openScheduleMcp } from './schedule-mcp.ts'
import type { Prompt, WarmSession } from './protocol.ts'

type Bridge = Awaited<ReturnType<typeof openScheduleMcp>>
function stamp(path: string, config = false) {
  try {
    const s = statSync(path)
    return [s.dev, s.ino, s.isDirectory() && !config ? 0 : s.mtimeMs, s.isDirectory() ? 0 : s.size]
  } catch {
    return null
  }
}
function fingerprint(file: string, p: Prompt, env: NodeJS.ProcessEnv) {
  const configs = [
    '.mcp.json',
    '.claude/skills',
    '.agents/skills',
    '.claude/commands',
    '.opencode',

    '.claude/settings.json',
    '.claude/settings.local.json',
    '.codex/config.toml',
    'opencode.json',
    'opencode.jsonc',
  ]
  const home = env.HOME || homedir()
  const base = env.CLAUDE_CONFIG_DIR || join(home, '.claude')
  const codex = env.CODEX_HOME || join(home, '.codex')
  const config = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode')
  const globals =
    p.agent === 'claude'
      ? [
          join(home, '.claude.json'),
          ...['settings.json', '.credentials.json', 'skills', 'commands'].map((k) => join(base, k)),
        ]
      : p.agent === 'codex'
        ? [
            join(home, '.agents/skills'),
            ...['auth.json', 'config.toml', 'skills'].map((k) => join(codex, k)),
          ]
        : [
            join(env.XDG_DATA_HOME || join(home, '.local/share'), 'opencode/auth.json'),
            ...['opencode.json', 'opencode.jsonc', 'skills', 'commands'].map((k) => join(config, k)),
          ]
  return createHash('sha256')
    .update(
      JSON.stringify([
        file,
        stamp(file),
        p.directory,
        stamp(p.directory),
        p.agent,
        p.model,
        p.codexGateway,
        p.effort,
        p.permission,
        p.nativeTiming,
        !!p.schedule,
        configs.map((name) => stamp(join(p.directory, name), true)),
        globals.map((path) => stamp(path, true)),
        env,
      ]),
    )
    .digest('hex')
}

export class ProcessLease {
  child?: ReturnType<typeof launch>
  warm?: WarmSession
  bridge?: Bridge
  tool?: Prompt['schedule']
  timer?: NodeJS.Timeout
  tag = ''
  cleanup?: () => Promise<void>
  current?: () => boolean
  private stopping?: Promise<void>
  idle?: () => void
  idleNotice?: (chunk: string) => boolean
  private discard = () => this.idle?.()
  private cancel?: () => void
  async prepare(p: Prompt) {
    this.tool = p.schedule
    if (!this.bridge && p.schedule && p.agent !== 'claude') {
      const { openScheduleMcp } = await import('./schedule-mcp.ts')
      this.bridge = await openScheduleMcp({
        call: (args) => this.tool?.call(args) ?? { error: true, text: '当前没有有效轮次' },
        receipt: () => undefined,
      })
    }
  }
  launch(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
    const child = (this.child = launch(file, args, cwd, env))
    child.stdout.setEncoding('utf8')
    // Listeners remain in place while idle. Unsolicited work must not reach another turn.
    child.stdout.on('data', (chunk: string) => {
      if (this.idle && !this.idleNotice?.(chunk)) this.discard()
    })
    child.on('error', this.discard)
    child.stdin.on('error', this.discard)
    child.stdout.on('error', this.discard)
    child.once('close', () => {
      this.cancel?.()
      this.discard()
    })
    return child
  }
  stop(failed = false) {
    this.idle = undefined
    this.tool = undefined
    clearTimeout(this.timer)
    return (this.stopping ??= this.dispose(failed))
  }
  private async dispose(failed: boolean) {
    const c = this.child
    if (c && c.exitCode === null && c.signalCode === null && c.pid) {
      await new Promise<void>((resolve) => {
        const kill = (sig: NodeJS.Signals) => {
          try {
            if (process.platform === 'win32') c.kill(sig)
            else process.kill(-c.pid!, sig)
          } catch {
            /* exited */
          }
        }
        const terminate = setTimeout(() => kill('SIGTERM'), failed ? 250 : 1200)
        const force = setTimeout(() => kill('SIGKILL'), 3000)
        this.cancel = () => {
          clearTimeout(terminate)
          clearTimeout(force)
          resolve()
        }
        c.stdin.end()
      })
    }
    await this.bridge?.close()
    await this.cleanup?.()
  }
}

function launch(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  return spawn(file, args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'ignore'],
    detached: process.platform !== 'win32',
  })
}

export class ProcessPool {
  private slots = new Map<string, ProcessLease>()
  private retiring = new Map<string, Promise<void>>()
  private closed = false
  private ttl: number | (() => number)
  private limit: number
  constructor(ttl: number | (() => number) = timeoutDefaults.warmMinutes * 60000, limit = 4) {
    this.ttl = ttl
    this.limit = limit
  }
  private lifetime() {
    return typeof this.ttl === 'number' ? this.ttl : this.ttl()
  }
  idlePid(key: string) {
    return this.slots.get(key)?.child?.pid
  }
  async take(key: string, file: string, p: Prompt, env: NodeJS.ProcessEnv) {
    return this.takeTagged(key, fingerprint(file, p, env), p.nativeId)
  }
  async takeTagged(key: string, tag: string, id?: string) {
    await this.retiring.get(key)
    const prior = this.slots.get(key)
    if (prior) {
      this.slots.delete(key)
      clearTimeout(prior.timer)
      prior.idle = undefined
      prior.idleNotice = undefined
      const child = prior.child
      if (
        this.lifetime() > 0 &&
        prior.tag === tag &&
        prior.warm?.id === id &&
        (!prior.current || prior.current()) &&
        child?.stdin.writable &&
        child.exitCode === null &&
        child.signalCode === null
      )
        return prior
      await prior.stop()
    }
    const lease = new ProcessLease()
    lease.tag = tag
    return lease
  }
  put(key: string, lease: ProcessLease, warm: WarmSession) {
    const child = lease.child
    const ttl = this.lifetime()
    if (
      ttl === 0 ||
      this.closed ||
      !child?.stdin.writable ||
      child.exitCode !== null ||
      child.signalCode !== null ||
      this.slots.has(key)
    )
      return false
    lease.warm = warm
    lease.tool = undefined
    lease.idle = () => {
      if (this.slots.get(key) === lease) void this.drop(key)
    }
    lease.timer = setTimeout(lease.idle, ttl)
    lease.timer.unref()
    this.slots.set(key, lease)
    if (this.slots.size > this.limit) void this.drop(this.slots.keys().next().value!)
    return true
  }
  prune() {
    for (const [key, lease] of this.slots) {
      if (!this.lifetime() || (lease.current && !lease.current())) void this.drop(key)
    }
  }
  drop(key: string) {
    const lease = this.slots.get(key)
    if (!lease) return this.retiring.get(key)
    this.slots.delete(key)
    const done = lease
      .stop()
      .catch(() => console.error('无法清理空闲 Agent 进程'))
      .finally(() => this.retiring.delete(key))
    this.retiring.set(key, done)
    return done
  }
  // Only completed turns are in slots. Detach them before yielding so a new
  // turn cannot borrow a retiring process. The pool stays open if publish aborts.
  async drainIdle() {
    for (const key of this.slots.keys()) this.drop(key)
    await Promise.all(this.retiring.values())
  }
  async close() {
    this.closed = true
    await this.drainIdle()
  }
}
