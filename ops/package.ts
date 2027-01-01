import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// Only the compiled local workbench and its runtime assets belong in this archive.
const stage = mkdtempSync(join(tmpdir(), 'egri-package-'))
const app = join(stage, 'Egri')
const archive = 'egri-portable.zip'
try {
  execFileSync(resolve('node_modules/.bin/tsc'), ['-p', 'tsconfig.package.json', '--outDir', app], {
    stdio: 'inherit',
  })
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
  pkg.scripts = { start: './egri' }
  writeFileSync(join(app, 'package.json'), JSON.stringify(pkg, null, 2) + '\n')
  mkdirSync(join(app, 'dist/assets'), { recursive: true })
  for (const path of [
    'LICENSE',
    'package-lock.json',
    'server/runtime/pty.py',
    'server/runtime/pi/launch.sh',
    'dist/index.html',
    'dist/egri.svg',
    'dist/app-192.png',
    'dist/app-512.png',
    'dist/manifest.webmanifest',
    'dist/sw.js',
  ])
    copyFileSync(path, join(app, path))
  for (const name of readdirSync('dist/assets')) {
    if (!/^[\w-]+\.(js|css)$/.test(name)) throw Error('Unexpected asset: ' + name)
    copyFileSync(join('dist/assets', name), join(app, 'dist/assets', name))
  }
  for (const name of ['egri', 'Start Egri.command', 'README.txt']) {
    copyFileSync(join('ops/portable', name), join(app, name))
    if (name !== 'README.txt') chmodSync(join(app, name), 0o755)
  }
  chmodSync(join(app, 'server/runtime/pi/launch.sh'), 0o755)
  execFileSync('zip', ['-q', '-X', '-r', archive, 'Egri'], { cwd: stage })
  const digest = createHash('sha256')
    .update(readFileSync(join(stage, archive)))
    .digest('hex')
  mkdirSync('artifacts', { recursive: true })
  copyFileSync(join(stage, archive), join('artifacts', archive))
  writeFileSync(join('artifacts', archive + '.sha256'), digest + '  ' + archive + '\n')
  console.log('Created artifacts/' + archive + '  SHA-256 ' + digest)
} finally {
  rmSync(stage, { recursive: true, force: true })
}
