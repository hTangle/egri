import { execFileSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { validName } from './snapshot.ts'
import { files, loadFile, modelDirectory, type ModelFile } from '../server/memory-encoder.ts'

const [action, host, name, ...rest] = process.argv.slice(2)
const target = ['verify', 'rollback', 'restore'].includes(action)
if (
  !['status', 'stage', 'activate', 'deploy', 'drill', 'backup', 'verify', 'restore', 'rollback'].includes(
    action,
  ) ||
  !/^[a-zA-Z0-9_][a-zA-Z0-9._-]*@[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(host || '') ||
  rest.length ||
  (target ? !name : name !== undefined)
)
  throw Error(
    '用法 npm run release -- status|stage|activate|deploy|drill|backup|verify|restore|rollback user@host [版本或备份名]',
  )
if (target) validName(name)
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const build = ['stage', 'deploy', 'drill'].includes(action)
if ((build || action === 'activate') && git('status', '--porcelain', '--untracked-files=normal'))
  throw Error('请先核对并提交本地修改，发布仅使用干净的 Git 提交')
const commit = git('rev-parse', 'HEAD')
const temp = mkdtempSync(join(tmpdir(), 'egri-build-'))
const work = join(temp, 'repo')
const transport = join(temp, 'transport')
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'"
try {
  mkdirSync(work)
  const archive = join(temp, 'source.tar')
  execFileSync('git', ['archive', '--format=tar', '-o', archive, commit])
  execFileSync('tar', ['-xf', archive, '-C', work])
  // Only operation scripts and explicitly listed release inputs cross SSH.
  cpSync(join(work, 'ops'), join(transport, 'ops'), { recursive: true })
  mkdirSync(join(transport, 'server'))
  cpSync(join(work, 'server/release.ts'), join(transport, 'server/release.ts'))
  cpSync(join(work, 'server/identity.ts'), join(transport, 'server/identity.ts'))
  cpSync(join(work, 'server/memory-encoder.ts'), join(transport, 'server/memory-encoder.ts'))
  writeFileSync(join(transport, 'package.json'), '{"type":"module"}')
  writeFileSync(
    join(transport, 'command.json'),
    JSON.stringify({ action, name, commit, host: host.split('@')[1] }),
  )
  if (build) {
    symlinkSync(join(process.cwd(), 'node_modules'), join(work, 'node_modules'))
    execFileSync('npm', ['run', 'build'], { cwd: work, stdio: 'inherit' })
    if (action === 'deploy' || action === 'stage')
      execFileSync(
        process.execPath,
        ['--test', '--test-reporter=dot', '--test-concurrency=2', 'tests/*.test.ts'],
        { cwd: work, stdio: 'inherit' },
      )
    const bundle = join(transport, 'bundle')
    mkdirSync(bundle)
    for (const file of [
      'server',
      'dist',
      'LICENSE',
      'package.json',
      'package-lock.json',
      'shared.ts',
      'timeouts.ts',
      'usage-stats.ts',
      'team.ts',
      'transcript.ts',
    ])
      cpSync(join(work, file), join(bundle, file), { recursive: true })
    // Ship only the three pinned public assets, never a copy of the data directory.
    if (existsSync(modelDirectory)) {
      const weights = join(bundle, 'data', 'bge-small-zh-v1.5')
      mkdirSync(weights, { recursive: true })
      for (const name of Object.keys(files) as ModelFile[])
        writeFileSync(join(weights, name), await loadFile(name))
    }
  }
  const file = join(temp, 'bundle.tar.gz')
  execFileSync('tar', ['--no-xattrs', '-czf', file, '-C', transport, '.'], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  })
  const body = readFileSync(file)
  const sum = createHash('sha256').update(body).digest('hex')
  const command = `set -eu
umask 077
app=egri
root="$HOME/.local/opt/$app"
test -d "$root"
stage=$(mktemp -d "$HOME/.local/opt/.egri-upload-XXXXXXXX")
trap 'rm -r -- "$stage"' EXIT
cat >"$stage/input.tar.gz"
echo "${sum}  $stage/input.tar.gz" | sha256sum --quiet -c -
tar -xzf "$stage/input.tar.gz" -C "$stage"
pid=$(systemctl --user show $app.service -p MainPID --value)
if test "$pid" -gt 1; then node=$(readlink -f "/proc/$pid/exe"); else node=$(command -v node || find "$HOME/.nvm/versions/node" -name node -type f | sort -V | tail -1); fi
test -x "$node"
systemd-run --user --quiet --wait --collect --pipe --property=UMask=0077 --property=WorkingDirectory="$stage" \\
  --setenv="PATH=$(dirname "$node"):/usr/local/bin:/usr/bin:/bin" \\
  /usr/bin/flock -n -E 75 "$root/.publish.lock" "$node" ops/host.ts`
  execFileSync(
    'ssh',
    [
      '-T',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=10',
      '-o',
      'ServerAliveInterval=15',
      host,
      'bash -c ' + quote(command),
    ],
    { input: body, stdio: ['pipe', 'inherit', 'inherit'] },
  )
} finally {
  rmSync(temp, { recursive: true })
}
