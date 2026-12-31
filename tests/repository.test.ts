import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import {
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  mkdirSync,
  linkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { childRepositories, inspectFiles } from '../server/runtime/repository.ts'
import { Store, secret } from '../server/store.ts'
import { Runtime } from '../server/runtime/manager.ts'

test('原生工作区浏览，Git 已暂存和未暂存独立读取，路径按字面匹配', async (t) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'egri-files-')))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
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
  git('init', '-q')
  const path = 'src/示例 [a].ts'
  mkdirSync(join(directory, 'src'))
  const save = (content: string) => writeFileSync(join(directory, path), content + '\n')
  save('first')
  git('add', '.')
  git('commit', '-qm', 'sample')
  save('second')
  git('add', '.')
  save('third')
  writeFileSync(join(directory, 'untracked.ts'), 'local')
  const store = new Store(':memory:', secret())
  t.after(() => store.db.close())
  const rt = new Runtime(store, { roots: [directory], files: { claude: 'test' } })
  const { id } = rt.request({ op: 'spawn', id: 'local', directory, agent: 'claude' }) as { id: string }
  const query = { op: 'files', id, kind: 'git', path: '.' }
  const state = (await rt.request(query)) as { diffs: unknown[] }
  assert.deepEqual(
    state.diffs,
    [true, false].map((staged) => ({ path, staged, added: '1', removed: '1' })),
  )
  for (const staged of [true, false]) {
    const r = await inspectFiles(directory, { kind: 'diff', path, staged })
    assert.match(r.text!, staged ? /\+second/ : /\+third/)
  }
  assert.deepEqual(await rt.request({ ...query, kind: 'file', path }), { text: 'third\n' })
  await assert.rejects(
    Promise.resolve(
      rt.request(query, () => {
        throw Error('已撤权')
      }),
    ),
    /撤权/,
  )
  assert.throws(() => rt.request({ ...query, directory: '/' }))
  await assert.rejects(inspectFiles(join(directory, 'src'), { kind: 'git', path: '.' }), /根目录/)
})

test('排除隐藏目录、链接、二进制、敏感文件名及越界路径', async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-files-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const path of ['.env', 'test.pem', 'safe.md', 'credentials.json'])
    writeFileSync(join(dir, path), 'text')
  symlinkSync('safe.md', join(dir, 'alias.ts'))
  symlinkSync(dir, join(dir, 'aliasDir'))
  const list = await inspectFiles(dir, { kind: 'directory', path: '.' })
  assert.deepEqual(list.entries, [{ name: 'safe.md', type: 'file' }])
  writeFileSync(join(dir, 'data.bin'), Buffer.of(0, 1, 2))
  linkSync(join(dir, 'test.pem'), join(dir, 'hard.ts'))
  for (const path of [
    '.env',
    'test.pem',
    'credentials.json',
    'alias.ts',
    'aliasDir/safe.md',
    'hard.ts',
    'data.bin',
    '../safe.md',
    '/etc/hosts',
  ])
    await assert.rejects(inspectFiles(dir, { kind: 'file', path }))
})

test('Git workspace isolates same-name diffs, tolerates empty parent and damaged siblings, skips links', async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-repos-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const query = { kind: 'git' as const, path: '.' }
  assert.deepEqual((await inspectFiles(dir, query)).repositories, [])
  mkdirSync(join(dir, '.git'))
  for (const name of ['web', 'api', 'clean', '.hidden']) {
    const cwd = join(dir, name)
    mkdirSync(cwd)
    execFileSync('git', ['init', '-q'], { cwd })
    execFileSync('git', ['symbolic-ref', 'HEAD', name === 'web' ? 'refs/heads/topic' : 'refs/heads/main'], {
      cwd,
    })
    if (name === 'clean') continue
    writeFileSync(join(cwd, 'index.ts'), name + ' staged\n')
    execFileSync('git', ['add', 'index.ts'], { cwd })
    writeFileSync(join(cwd, 'index.ts'), name + ' latest\n')
  }
  mkdirSync(join(dir, 'broken', '.git'), { recursive: true })
  symlinkSync('web', join(dir, 'alias'))
  mkdirSync(join(dir, 'indirect'))
  symlinkSync('../api/.git', join(dir, 'indirect', '.git'))
  const store = new Store(':memory:', secret())
  t.after(() => store.db.close())
  const rt = new Runtime(store, { roots: [dir], files: { claude: 'test' } })
  const { id } = rt.request({ op: 'spawn', id: 'local', directory: dir, agent: 'claude' }) as { id: string }
  const read = (query: object) =>
    Promise.resolve(rt.request({ op: 'files', id, ...query })) as ReturnType<typeof inspectFiles>
  const result = await read(query)
  assert.deepEqual(result.repositories, [
    { name: 'api', branch: 'main', changes: 2 },
    { name: 'broken', changes: 0, unavailable: true },
    { name: 'clean', branch: 'main', changes: 0 },
    { name: 'web', branch: 'topic', changes: 2 },
  ])
  assert.equal(result.diffs?.length, 4)
  const diff = { kind: 'diff', path: 'index.ts' }
  for (const d of result.diffs!) {
    const result = await read({ ...diff, ...{ repository: d.repository, staged: d.staged } })
    assert.ok(result.text?.includes('+' + d.repository + (d.staged ? ' staged' : ' latest')))
  }
  for (const repository of [
    'alias',
    'indirect',
    '../api',
    'web/.git',
    '.hidden',
    './web',
    'web/../api',
    '/tmp',
    'web\\sub',
  ]) {
    await assert.rejects(read({ ...diff, repository }), { statusCode: 403 })
  }
  execFileSync('git', ['init', '-q'], { cwd: dir })
  execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/parent'], { cwd: dir })
  assert.equal((await read(query)).repositories?.[0].branch, 'parent')
})

test('Git view includes local linked worktrees without adding sharing roots or following foreign pointers', async (t) => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'egri-trees-')))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const dir = join(parent, 'project')
  const cwd = join(dir, 'main')
  mkdirSync(cwd, { recursive: true })
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd },
    )
  git('init', '-q')
  git('symbolic-ref', 'HEAD', 'refs/heads/main')
  git('commit', '--allow-empty', '-qm', 'base')
  const child = join(dir, 'other')
  git('worktree', 'add', '-q', '-b', 'topic', child)
  writeFileSync(join(child, 'new.md'), 'inside\n')
  git('-C', child, 'add', 'new.md')
  const list = { kind: 'git' as const, path: '.' }
  const diff = { kind: 'diff' as const, path: 'new.md', repository: 'other', staged: true }
  assert.deepEqual(await childRepositories(dir), [cwd])
  const marker = join(child, '.git')
  const original = readFileSync(marker, 'utf8')
  const admin = original.trim().slice('gitdir: '.length)
  writeFileSync(marker, 'gitdir: ../main/.git/worktrees/other\n')
  assert.deepEqual((await inspectFiles(dir, list)).repositories?.[1], {
    name: 'other',
    branch: 'topic',
    changes: 1,
  })
  assert.match((await inspectFiles(dir, diff)).text!, /\+inside/)
  writeFileSync(join(admin, 'gitdir'), join(dir, 'different', '.git'))
  await assert.rejects(inspectFiles(dir, diff), { statusCode: 403 })
  writeFileSync(join(admin, 'gitdir'), marker)
  writeFileSync(join(admin, 'commondir'), parent)
  await assert.rejects(inspectFiles(dir, diff), { statusCode: 403 })
  writeFileSync(join(admin, 'commondir'), '../..')
  const outside = join(parent, 'external')
  mkdirSync(outside)
  symlinkSync(cwd, join(dir, 'linked'))
  for (const path of [
    join(outside, '.git/worktrees/other'),
    join(dir, 'linked/.git/worktrees/other'),
    cwd,
  ]) {
    writeFileSync(marker, 'gitdir: ' + path + '\n')
    await assert.rejects(inspectFiles(dir, diff), { statusCode: 403 })
  }
  writeFileSync(marker, original)
  assert.equal((await inspectFiles(dir, list)).repositories?.length, 2)
})
