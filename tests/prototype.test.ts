import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspectFiles } from '../server/runtime/repository.ts'
import { pictureBytes } from '../shared.ts'

test('原型按真实内容读取图片，沿用版本、大小和路径检查', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'egri-proto-files-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const read = (path: string, version = '') => inspectFiles(root, { kind: 'file', path, version })
  writeFileSync(join(root, '原型.PNG'), Buffer.from('89504e470d0a1a0a', 'hex'))
  const image = await read('原型.PNG')
  assert.match(image.image!, /^data:image\/png;base64,/)
  assert.ok(image.version)
  assert.deepEqual(await read('原型.PNG', image.version), { version: image.version })
  writeFileSync(join(root, 'x.jpg'), '<svg></svg>')
  await assert.rejects(read('x.jpg'), /图片格式/)
  writeFileSync(join(root, 'x.htm'), 'a'.repeat(600 * 1024))
  assert.equal((await read('x.htm')).text?.length, 600 * 1024)
  symlinkSync(join(root, 'x.htm'), join(root, 'link.html'))
  await assert.rejects(read('link.html'), /符号链接/)
  await assert.rejects(read('../x.htm'))
  writeFileSync(join(root, 'x.htm'), Buffer.alloc(4 * 1024 * 1024 + 1))
  await assert.rejects(read('x.htm'), /超过/)
  writeFileSync(join(root, 'x.png'), Buffer.alloc(pictureBytes + 1))
  await assert.rejects(read('x.png'), /超过/)
})
