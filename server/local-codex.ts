import { spawnSync } from 'node:child_process'
import { accessSync, constants, mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'

const macCandidates = [
  '/Applications/Codex.app/Contents/Resources/codex',
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
]
export function compatibleCodex(version: string) {
  const match = /\bcodex-cli (\d+)\.(\d+)\.\d+/.exec(version)
  return !!match && (Number(match[1]) > 0 || Number(match[2]) >= 154)
}

function versionOf(file: string) {
  const result = spawnSync(file, ['--version'], {
    encoding: 'utf8',
    timeout: 5000,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  return result.status === 0 ? result.stdout.match(/\bcodex-cli [\d.]+(?:-[\w.-]+)?/)?.[0] : undefined
}

export function selectCodex(
  path: string,
  override?: string,
  candidates = process.platform === 'darwin' ? macCandidates : [],
) {
  const current = path
    .split(delimiter)
    .filter(isAbsolute)
    .map((dir) => join(dir, 'codex'))
    .find((file) => {
      try {
        accessSync(file, constants.X_OK)
        return statSync(file).isFile()
      } catch {
        return false
      }
    })
  const initial = current && versionOf(current)
  if (!override && compatibleCodex(initial ?? '')) return { file: current, version: initial, onPath: true }
  if (override && !isAbsolute(override)) throw Error('EGRI_CODEX_BIN 需要指向绝对路径')
  for (const file of override ? [override] : candidates) {
    const version = versionOf(file)
    if (!version || !compatibleCodex(version)) continue
    return { file, version, onPath: false }
  }
  if (override) throw Error('无法运行指定的 Codex 或版本低于 0.154.0')
  return { file: current, version: initial, onPath: true }
}

export function runnerCodex(home: string, path: string, override?: string, candidates?: string[]) {
  const { file, version, onPath } = selectCodex(path, override, candidates)
  if (onPath || !file) return { path, file, version }
  // Only Runner needs a private PATH entry. Native sessions spawn the binary directly.
  const bin = mkdtempSync(join(home, 'cli-'))
  symlinkSync(file, join(bin, 'codex'))
  return {
    file,
    version,
    path: bin + delimiter + path,
    close() {
      rmSync(bin, { recursive: true, force: true })
    },
  }
}
