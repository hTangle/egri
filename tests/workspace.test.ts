import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { Runtime } from '../server/runtime/manager.ts'
import { Store, secret } from '../server/store.ts'

test('隔离目录内的只读终端、分支切换和受管工作树清理', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'egri-workspace-')))
  const dir = join(root, 'project')
  mkdirSync(dir)
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
      cwd: dir,
    })
  git('init', '-q', '--template=')
  git('symbolic-ref', 'HEAD', 'refs/heads/baseline')
  writeFileSync(join(dir, 'file.md'), 'hello')
  writeFileSync(join(dir, '.gitignore'), 'cache')
  git('add', '.')
  git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'version')
  git('branch', 'next')
  const store = new Store(':memory:', secret())
  const runtime = new Runtime(store, { files: { claude: 'inactive' }, roots: [dir] })
  t.after(() => {
    store.db.close()
    rmSync(root, { recursive: true, force: true })
  })
  const { id } = runtime.request({ op: 'spawn', id: 'local', agent: 'claude', directory: dir }) as {
    id: string
  }
  const grant = { op: 'consoleGrant', id, confirm: true }
  assert.throws(() => runtime.request(grant, () => {}, 'feishu'))
  const owner = store.accounts.get('admin')!
  store.accounts.put({ ...owner, timeouts: { ...store.timeouts, readGrantMinutes: 8 } })
  const before = Date.now()
  const { ticket, minutes, expires } = runtime.request(grant) as {
    ticket: string
    minutes: number
    expires: number
  }
  assert.equal(minutes, 8)
  assert.ok(expires >= before + 8 * 60000 && expires <= Date.now() + 8 * 60000)
  store.accounts.put(owner)
  const terminal = { op: 'consoleRead', id, line: 'cat file.md', ticket }
  assert.throws(() => runtime.request(terminal, () => {}, 'feishu'))
  assert.throws(() => runtime.request({ ...terminal, confirm: false }))
  assert.deepEqual(await runtime.request(terminal), { text: 'hello' })
  for (const line of ['cat ../file.md', 'cat .git/config', 'ls; echo bad', 'git reset', 'git diff | sh'])
    await assert.rejects(async () => runtime.request({ ...terminal, line }))
  const other = runtime.request({ op: 'spawn', id: 'local', agent: 'claude', directory: dir }) as {
    id: string
  }
  assert.throws(() => runtime.request({ ...terminal, id: other.id }))
  runtime.request({ op: 'consoleClose', id, ticket })
  assert.throws(() => runtime.request(terminal))
  const { revision } = (await runtime.request({ id, op: 'branches' })) as { revision: string }
  const run = async (op: string, value = '') => runtime.request({ id, op, value, revision, confirm: true })
  writeFileSync(join(dir, 'untracked'), 'busy')
  await assert.rejects(run('switchBranch', 'next'), /未提交/)
  rmSync(join(dir, 'untracked'))
  await assert.rejects(run('switchBranch', '--force'))
  const switched = run('switchBranch', 'next')
  await assert.rejects(run('addTree'), /正在变更/)
  await switched
  assert.equal(git('symbolic-ref', '--short', 'HEAD').toString().trim(), 'next')
  const { directory } = (await run('addTree')) as { directory: string }
  assert.ok(existsSync(join(directory, 'file.md')))
  await assert.rejects(run('removeTree', join(root, 'unowned')))
  writeFileSync(join(directory, 'cache'), 'ignored')
  await assert.rejects(run('removeTree', directory))
  assert.ok(existsSync(join(directory, 'cache')))
  rmSync(join(directory, 'cache'))
  await run('removeTree', directory)
  assert.equal(existsSync(directory), false)
})
