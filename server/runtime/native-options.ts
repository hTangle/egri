import { constants } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Prompt } from './protocol.ts'

export async function config(file: string) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > 1024 * 1024) throw Error('invalid settings')
    return await handle.readFile('utf8')
  } finally {
    await handle.close()
  }
}

const inspectVersion = promisify(execFile)
let openCodeVersion: { tag: string; minor: number } | undefined

// Older OpenCode builds can interpret mcp.timeout as a server declaration.
// Share the probe with native checklists and cache it until the executable changes.
async function v2Minor(file: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  try {
    const info = await stat(file)
    const tag = JSON.stringify([file, info.dev, info.ino, info.size, info.mtimeMs])
    if (openCodeVersion?.tag === tag) return openCodeVersion.minor
    const version = await inspectVersion(file, ['--version'], {
      env,
      signal,
      timeout: 4000,
      maxBuffer: 8192,
    })
    const match = /^(?:opencode\s+)?v?2\.(\d+)\.\d+\b/i.exec(version.stdout.trim())
    const minor = match ? Number(match[1]) : -1
    openCodeVersion = { tag, minor }
    return minor
  } catch {
    return -1
  }
}

export async function supportsOpenCodeTiming(file: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  return (await v2Minor(file, env, signal)) >= 0
}

// Do not replace explicit user/project choices. Skip opt-in on unreadable
// settings, including symlinks, and leave parsing JSONC to the CLI.
async function hasSetting(paths: string[], key: string) {
  const found = await Promise.all(
    paths.map(async (path) => {
      try {
        return (await config(path)).includes('"' + key + '"')
      } catch (err) {
        return (err as NodeJS.ErrnoException).code !== 'ENOENT'
      }
    }),
  )
  return found.some(Boolean)
}

// Only enable the native tools. The agent decides if and when to use them.
export async function todoEnvironment(
  file: string,
  p: Prompt,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<NodeJS.ProcessEnv> {
  if (
    !p.enableTodoTools ||
    p.privateTask ||
    p.deviceTask ||
    p.manualCompact ||
    p.continuation ||
    p.permission === 'read-only' ||
    p.schedule ||
    p.plugin
  )
    return env
  const home = env.HOME || homedir()
  if (p.agent === 'claude') {
    const key = 'CLAUDE_CODE_ENABLE_TODO_TOOLS'
    if (
      env[key] !== undefined ||
      (await hasSetting(
        [
          join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'settings.json'),
          join(p.directory, '.claude/settings.json'),
          join(p.directory, '.claude/settings.local.json'),
        ],
        key,
      ))
    )
      return env
    return { ...env, [key]: '1' }
  }
  if (
    p.agent !== 'opencode' ||
    env.OPENCODE_CONFIG ||
    env.OPENCODE_CONFIG_DIR ||
    env.OPENCODE_CONFIG_CONTENT !== undefined
  )
    return env
  const dirs = [
    join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode'),
    p.directory,
    join(p.directory, '.opencode'),
  ]
  if (
    await hasSetting(
      dirs.flatMap((d) => ['opencode.json', 'opencode.jsonc'].map((f) => join(d, f))),
      'todo',
    )
  )
    return env
  if ((await v2Minor(file, env, signal)) < 4) return env
  return { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify({ experimental: { todo: true } }) }
}
