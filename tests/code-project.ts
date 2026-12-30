import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export function codeProject() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'egri-code-')))
  const directory = join(root, '账单项目')
  const path = 'src/invoice.ts'
  const marker = 'CLOUD-' + randomBytes(5).toString('hex').toUpperCase()
  const source = (value: string) => "export function lookupInvoice() {\n  return '" + value + "'\n}\n"
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: directory },
    )
  const put = (name: string, text: string | Buffer) => writeFileSync(join(directory, name), text)
  function commit() {
    git('add', '.')
    git('commit', '-qm', 'sample')
    return git('rev-parse', 'HEAD').toString().trim()
  }
  mkdirSync(join(directory, 'src'), { recursive: true })
  git('init', '-q')
  put(path, source(marker))
  put('other.ts', source('UNSELECTED'))
  put('.env', 'ignored')
  const sha = commit()
  put(path, source('STAGED'))
  git('add', path)
  put(path, source('WORKTREE'))
  return {
    directory,
    home: join(root, 'state'),
    marker,
    git,
    path,
    sha,
    source,
    commit,
    put,
    dispose: () => rmSync(root, { recursive: true, force: true }),
  }
}
