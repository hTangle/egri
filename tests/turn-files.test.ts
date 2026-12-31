import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  mkdtempSync,
  realpathSync,
  readFileSync,
  writeFileSync,
  rmSync,
  existsSync,
  unlinkSync,
  symlinkSync,
} from 'node:fs'
import { inspectFiles } from '../server/runtime/repository.ts'
import { saveDocument, TurnFiles } from '../server/runtime/turn-files.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { secret, Store } from '../server/store.ts'
import type { TurnFile } from '../shared.ts'
import { setTimeout as sleep } from 'node:timers/promises'

function lab(t: import('node:test').TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-snap-')))
  const db = new DatabaseSync(':memory:')
  const files = new TurnFiles(db)
  const path = (p: string) => join(dir, p)
  const put = (p: string, text: string) => writeFileSync(path(p), text)
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, path, files, put }
}
test('保留未提交文本、换行、创建/删除，阻止跨会话、并发覆盖与重复恢复', async (t) => {
  const { dir, path, files, put } = lab(t)
  put('a.md', '保存\r\n')
  put('old', '')
  const c = await files.begin(dir)
  put('a.md', '覆盖\n')
  put('new', '新建')
  unlinkSync(path('old'))
  await files.settle(c, 's', '1')
  const rows = files.list('s')
  assert.deepEqual(
    rows.map((r) => r.kind),
    ['修改', '新增', '删除'],
  )
  const [edit, create, remove] = rows.map((r) => r.version)
  assert.throws(() => files.inspect('other', dir, edit, true))
  assert.match(files.inspect('s', dir, edit, false).diff, /保存/)
  put('a.md', '刚改的')
  assert.throws(() => files.inspect('s', dir, edit, true))
  assert.equal(readFileSync(path('a.md'), 'utf8'), '刚改的')
  put('a.md', '覆盖\n')
  for (const version of [edit, create, remove]) files.inspect('s', dir, version, true)
  assert.equal(readFileSync(path('a.md'), 'utf8'), '保存\r\n')
  assert(!existsSync(path('new')))
  assert.equal(readFileSync(path('old'), 'utf8'), '')
  assert.throws(() => files.inspect('s', dir, create, true))
})
test('Continuations check settled files and preserve the original undo point', async (t) => {
  const { dir, path, files, put } = lab(t)
  put('code', 'original')
  const start = await files.begin(dir)
  put('code', 'first')
  put('temp', 'temporary')
  await files.settle(start, 's', 'turn')
  const old = files.list('s')[0].version
  assert.ok(files.matches(dir, 's', 'turn'))
  put('code', 'unexpected')
  assert.equal(files.matches(dir, 's', 'turn'), false)
  put('code', 'first')
  const more = await files.begin(dir)
  put('code', 'second')
  unlinkSync(path('temp'))
  await files.settle(more, 's', 'turn', true)
  assert.equal(files.list('s').length, 1)
  assert.throws(() => files.inspect('s', dir, old, true))
  files.inspect('s', dir, files.list('s')[0].version, true)
  assert.equal(readFileSync(path('code'), 'utf8'), 'original')
})
test('Git 忽略变化、凭据、二进制、符号链接不生成可误删快照', async (t) => {
  const { dir, path, files, put } = lab(t)
  execFileSync('git', ['init', '-q', dir])
  put('.gitignore', 'already\n')
  put('already', 'preserve')
  put('test.md', 'ok')
  put('plain.txt', 'password=private')
  const c = await files.begin(dir)
  put('.gitignore', '')
  put('plain.txt', 'public')
  put('.env', 'invisible')
  put('data', '\0')
  put('test.md', 'updated')
  await files.settle(c, 's', '2')
  const rows = files.list('s')
  assert.deepEqual(
    rows.map((r) => r.path),
    ['test.md'],
  )
  unlinkSync(path('test.md'))
  symlinkSync('already', path('test.md'))
  assert.throws(() => files.inspect('s', dir, rows[0].version, true))
  assert.equal(readFileSync(path('already'), 'utf8'), 'preserve')
})
test('同目录多会话重叠期间，文件变更只能预览', async (t) => {
  const { dir, files, put } = lab(t)
  const a = await files.begin(dir),
    b = await files.begin(dir)
  put('same', 'a')
  await files.settle(a, 'a', '1')
  await files.settle(b, 'b', '2')
  for (const id of ['a', 'b']) {
    const v = files.list(id)[0].version
    assert.match(files.inspect(id, dir, v, false).reason!, /其他会话/)
    assert.throws(() => files.inspect(id, dir, v, true))
  }
})
test('失败轮次保留文件快照，恢复仅限网页授权且明确确认', async (t) => {
  const { dir, put, path } = lab(t)
  const store = new Store(':memory:', secret())
  const runtime = new Runtime(store, {
    files: { claude: 'fixture' },
    roots: [dir],
    snapshots: true,
    run: async (_file, _prompt, out) => {
      out.step('read', { name: 'Read', status: 'completed' })
      out.step('write', { name: 'Edit', status: 'running' })
      put('doc.md', '一半')
      return '中断'
    },
  })
  t.after(async () => {
    await runtime.shutdown()
    store.db.close()
  })
  put('doc.md', 'before')
  const { id } = runtime.request({ op: 'spawn', id: 'local', agent: 'claude', directory: dir }) as {
    id: string
  }
  runtime.request({ op: 'send', id, text: '修改' })
  for (let i = 0; i < 100 && !(runtime.request({ op: 'turnFiles', id }) as TurnFile[]).length; i++)
    await sleep(20)
  const [{ version }] = runtime.request({ op: 'turnFiles', id }) as TurnFile[]
  const { outcome } = runtime.detail(id)
  assert.equal(outcome?.last, 'Read')
  assert.equal(outcome?.uncertain, 1)
  assert.equal(outcome?.files, 1)
  const a = { op: 'restoreTurnFile', version, id, confirm: true }
  assert.throws(() => runtime.request(a, () => {}, 'feishu'))
  assert.throws(() => runtime.request({ ...a, confirm: false }))
  assert.throws(() =>
    runtime.request(a, () => {
      throw Error('expired')
    }),
  )
  runtime.request(a)
  assert.equal(readFileSync(path('doc.md'), 'utf8'), 'before')
})
test('版本编辑保留 BOM、换行并拒绝陈旧版本、凭据、链接和路径穿越', async (t) => {
  const { dir, path, put } = lab(t)
  put('f.md', '\ufeff原文\r\n')
  const version = (await inspectFiles(dir, { kind: 'file', path: 'f.md', version: '' })).version!
  saveDocument(dir, 'f.md', version, '新版\n')
  assert.equal(readFileSync(path('f.md'), 'utf8'), '\ufeff新版\r\n')
  assert.throws(() => saveDocument(dir, 'f.md', version, '覆盖'))
  const next = (await inspectFiles(dir, { kind: 'file', path: 'f.md', version: '' })).version!
  assert.throws(() => saveDocument(dir, 'f.md', next, 'secret: 123'))
  symlinkSync(path('f.md'), path('link.md'))
  for (const p of ['link.md', '../f.md', '.env']) assert.throws(() => saveDocument(dir, p, next, '不可写'))
})
test('整轮恢复先检查全部版本，部分失败保留未完成清单', async (t) => {
  const { dir, path, files, put } = lab(t)
  put('a', 'dirty')
  put('b', 'old')
  const capture = await files.begin(dir)
  put('a', 'new')
  put('b', 'new')
  await files.settle(capture, 's', 't')
  const ids = files.list('s').map((v) => v.version)
  assert.throws(() => files.group('s', dir, 't', ids.slice(1), true))
  assert.equal(files.group('s', dir, 't', ids, false).previews?.length, 2)
  put('b', 'changed')
  assert.throws(() => files.group('s', dir, 't', ids, true))
  assert.equal(readFileSync(path('a'), 'utf8'), 'new')
  put('b', 'new')
  const inspect = files.inspect.bind(files)
  files.inspect = (s, d, v, apply) => {
    if (apply && v === ids[1]) throw Error('IO')
    return inspect(s, d, v, apply)
  }
  const partial = files.group('s', dir, 't', ids, true)
  assert.deepEqual(partial.restored, ['a'])
  assert.deepEqual(partial.remaining, ['b'])
  assert.equal(readFileSync(path('a'), 'utf8'), 'dirty')
})
