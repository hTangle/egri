import { commandFingerprint, environmentPlugin } from './integration-plugins.ts'
import type { AssistantLimits } from '../shared.ts'
import { createHash, randomBytes } from 'node:crypto'
import { lstatSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { runLegacyScript } from './legacy-environment.ts'
import { hideLocalPaths } from './assistant-paths.ts'
import { safeContent } from './assistant-content.ts'
import { runQuery, RemoteReadError, queryFailure } from './assistant-query.ts'

// Native execution is opt-in per Egri host and per reviewed script version.
// Hand the verified bytes to Bash: a concurrent skill update cannot replace them.
export function nativeEnvironmentScript(root: string, home = homedir()) {
  if (!environmentPlugin?.allowNative) return
  commandFingerprint()
  // A registry approval must never authorize a change of trust boundary.
  const suffix = environmentPlugin.transport === 'skill' ? '.skill.sha256' : '.sha256'
  const pin = join(home, '.config', 'egri', environmentPlugin.skill + suffix)
  const info = lstatSync(pin, { throwIfNoEntry: false })
  if (!info) {
    if (environmentPlugin.transport === 'skill') throw Error('environment skill not approved')
    return
  }
  if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077 || info.size > 128)
    throw Error('invalid environment skill approval')
  const file = join(root, 'scripts', environmentPlugin.script)
  const stat = lstatSync(file)
  if (!stat.isFile() || realpathSync(file) !== file || stat.size > 48000)
    throw Error('invalid environment script')
  const script = readFileSync(file)
  if (createHash('sha256').update(script).digest('hex') !== readFileSync(pin, 'utf8').trim())
    throw Error('environment skill changed')
  if (!script.length || script.includes(0)) throw Error('invalid environment script')
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(script)
}

// Only the fixed query runs inside the frame. Providers may print connection
// metadata, echo the entire command, or emit diagnostics before and after it.
function frame(command: string) {
  const nonce = randomBytes(18).toString('hex')
  const start = 'EGRI_BEGIN_' + nonce
  const end = 'EGRI_END_' + nonce
  return {
    command: `printf '\\n%s\\n' '${start}' && ( ${command} ) && printf '\\n%s\\n' '${end}'`,
    result(code: number | null, stdout: string, stderr: string) {
      const lines = stdout.replaceAll('\r\n', '\n').split('\n')
      const a = lines.indexOf(start)
      if (code !== 0) {
        if (
          a >= 0 &&
          /forbidden|unauthorized|notfound|not found in namespace|kubectl: (?:command )?not found/i.test(
            stderr,
          )
        )
          throw queryFailure(stderr)
        const reason = /timed? ?out/i.test(stderr) ? '环境技能报告超时。' : '环境技能执行失败。'
        throw Object.assign(new RemoteReadError(reason), { blocksHost: true })
      }
      const b = lines.indexOf(end)
      if (a < 0 || b <= a || lines.lastIndexOf(start) !== a || lines.lastIndexOf(end) !== b)
        throw Object.assign(new RemoteReadError('环境技能未返回完整查询结果，已丢弃本次输出。'), {
          blocksHost: true,
        })
      return lines.slice(a + 1, b).join('\n')
    },
  }
}

export async function runEnvironmentScript(
  script: string,
  root: string,
  id: string,
  command: string,
  signal: AbortSignal,
  limits?: AssistantLimits,
  scope: 'owner' | 'group' = 'owner',
) {
  if (!/^[0-9a-f]{24}$/.test(id)) throw Error('invalid environment id')
  if (environmentPlugin?.transport !== 'skill')
    return runLegacyScript(script, root, id, command, signal, limits, scope)
  signal.throwIfAborted()
  const query = frame(command)
  // Launch in the same turn as the final authorization check.
  const work = mkdtempSync(join(environmentPlugin.scratchRoot ?? tmpdir(), 'egri-query-'))
  try {
    const output = await runQuery(
      '/bin/bash',
      ['--noprofile', '--norc', '-c', script, 'environment.sh', id, query.command],
      signal,
      root,
      { work, result: query.result },
      limits,
    )
    const masked = hideLocalPaths(output).replaceAll(id, '[环境编号]')
    if (!(await safeContent(masked))) throw new RemoteReadError('查询结果含敏感信息，已隐藏。')
    return masked
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}
