import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync, mkdirSync, linkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { inspectFiles } from '../server/runtime/repository.ts'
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
