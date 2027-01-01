import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// Resolve paths supplied by the caller before switching to the packaged workspace.
const projects = process.argv.slice(2).map((path) => resolve(path))
if (process.env.EGRI_NATIVE_HOME) process.env.EGRI_NATIVE_HOME = resolve(process.env.EGRI_NATIVE_HOME)
process.chdir(resolve(import.meta.dirname, '../..'))

const stamp = 'node_modules/.egri-ready'
const fingerprint = createHash('sha256')
  .update(readFileSync('package-lock.json'))
  .update([process.platform, process.arch, process.versions.modules].join('/'))
  .digest('hex')

// A failed or interrupted install must not count as ready. SQLite releases the
// install lock even if the launcher is killed.
const lock = new DatabaseSync('.egri-install.lock')
try {
  lock.exec('BEGIN EXCLUSIVE')
} catch {
  console.error('Another Egri launch may be installing dependencies. Please try again shortly.')
  process.exit(1)
}
try {
  if (!existsSync(stamp) || readFileSync(stamp, 'utf8') !== fingerprint) {
    console.log('Installing Egri runtime dependencies with npm. This may take a few minutes ...')
    const result = spawnSync('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
      stdio: 'inherit',
      env: { ...process.env, ONNXRUNTIME_NODE_INSTALL: 'skip' },
    })
    if (result.status !== 0)
      throw Error('Dependency installation failed. Check npm connectivity and restart Egri.')
    writeFileSync(stamp, fingerprint)
  }
} finally {
  lock.close()
}
process.argv = [process.execPath, resolve('server/native.js'), ...projects]
await import('../../server/native.ts')
