import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
  existsSync,
  readFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { Runtime } from '../server/runtime/manager.ts'
import { Store, secret } from '../server/store.ts'
import { openCodeExport } from '../server/runtime/history/opencode.ts'
import { forkBefore } from '../server/runtime/opencode-api.ts'
import { readUploads, withUploads } from '../server/runtime/attachments.ts'
import { originalQuestion } from '../server/runtime/title.ts'
import { codexPrompt, extensions } from '../server/runtime/extensions.ts'

function project(t: { after: (f: () => void) => void }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'egri-tools-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}
test('OpenCode only offers native boundaries before a new user, validates CLI path and response', async (t) => {
  const directory = project(t)
  const data = {
    info: { id: 'ses_one', location: { directory } },
    messages: [
      { id: 'msg_A', type: 'user', text: 'a' },
      { id: 'msg_B', type: 'assistant', content: 'b' },
      { id: 'msg_C', type: 'idle' },
      { id: 'msg_D', type: 'user', text: 'd' },
      { id: 'msg_E', type: 'assistant', content: 'e' },
    ],
  }
  const { lines } = openCodeExport(data, 'ses_one', directory)
  assert.deepEqual(
    lines.map((l) => l.point),
    [undefined, 'msg_D', undefined, undefined],
  )
  const file = join(directory, 'test-cli')
  writeFileSync(
    file,
    `#!/usr/bin/env node
 const a=process.argv.slice(2)
 if(a[2]!=='/api/session/ses_one/fork'||JSON.parse(a[4]).before!=='msg_D')process.exit(1)
 console.log(JSON.stringify({data:{id:'ses_copy',location:{directory:process.cwd()}}}))`,
    { mode: 0o700 },
  )
  const target = { agent: 'opencode' as const, directory, file }
  assert.equal(await forkBefore(target, 'ses_one', 'msg_D', () => {}), 'ses_copy')
  await assert.rejects(forkBefore(target, 'ses_one', '../bad', () => {}))
  await assert.rejects(
    forkBefore(target, 'ses_one', 'msg_D', () => {
      throw Error('revoked')
    }),
  )
})

test('一次性附件校验范围、类型、敏感信息、总量和中断后的清理', async () => {
  const id = randomUUID(),
    file = { name: '说明.pdf', data: Buffer.from('%PDF-1.7').toString('base64'), session: id }
  const docs = readUploads(id, [file])
  assert.throws(() => readUploads(randomUUID(), [file]))
  for (const name of ['../a.pdf', 'token.json', '.env', 'key.exe', 'x.docx'])
    assert.throws(() => readUploads(id, [{ ...file, name }]))
  assert.throws(() => readUploads(id, [file, file]))
  assert.throws(() =>
    readUploads(id, [{ ...file, name: 'x.txt', data: Buffer.from('password:secret').toString('base64') }]),
  )
  assert.throws(() =>
    readUploads(id, [
      { ...file, name: 'x.log', data: Buffer.alloc(12 * 1024 * 1024 + 1).toString('base64') },
    ]),
  )
  let path = ''
  await assert.rejects(
    withUploads(docs, async (suffix) => {
      path = JSON.parse(suffix.split('\n').at(-1)!)[0]
      assert.equal(readFileSync(path, 'utf8'), '%PDF-1.7')
      assert.equal(originalQuestion('task' + suffix), 'task')
      throw Error('aborted')
    }),
    /aborted/,
  )
  assert.ok(!existsSync(path))
})

test('终端独占与权限撤销，飞书不持有附件或扩展读取权限', async (t) => {
  const directory = project(t)
  const store = new Store(':memory:', secret())
  const rt = new Runtime(store, { files: { codex: 'inactive' }, roots: [directory] })
  t.after(async () => {
    await rt.shutdown()
    store.db.close()
  })
  const spawn = (permission: string) =>
    (rt.request({ op: 'spawn', id: 'local', directory, agent: 'codex', permission }) as { id: string }).id
  const id = spawn('default'),
    restricted = spawn('read-only')
  await assert.rejects(rt.terminal(restricted, () => {}))
  assert.throws(() => rt.request({ op: 'extensions', id, confirm: true }, () => {}, 'feishu'))
  assert.throws(() =>
    rt.request(
      { op: 'send', id, text: 'hi', documents: [{ name: 'doc.txt', session: id, data: 'YWJj' }] },
      () => {},
      'feishu',
    ),
  )
  let active = true
  const lease = await rt.terminal(id, () => assert.ok(active))
  await assert.rejects(rt.terminal(id, () => {}))
  assert.throws(() => rt.request({ op: 'send', id, text: 'hi' }))
  active = false
  assert.throws(() => lease.check())
  lease.release()
  rt.checkProject(directory)
})

test('Codex 发现技能和 MCP 名称，配置值与提示主体仅留在本机，模板必须单独预览', async (t) => {
  const directory = project(t)
  const current = process.env.CODEX_HOME
  process.env.CODEX_HOME = directory
  t.after(() => {
    if (current) process.env.CODEX_HOME = current
    else delete process.env.CODEX_HOME
  })
  const file = join(directory, 'codex')
  mkdirSync(join(directory, 'prompts'))
  writeFileSync(
    join(directory, 'prompts', 'notes.md'),
    '---\ndescription: private\n---\npreview only $ARGUMENTS',
  )
  writeFileSync(
    file,
    `#!/usr/bin/env node
 const lines=require('node:readline').createInterface({input:process.stdin})
 lines.on('line',line=>{
 const {method,id}=JSON.parse(line)
 if(id==null)return
 const result=method==='initialize'?{}:method==='skills/list'?{data:[{cwd:process.cwd(),skills:[{name:'test-skill',enabled:true}]}]}:{data:[{name:'catalog',tools:{lookup:{secret:'private'}}}]}
 console.log(JSON.stringify({id,result}))
 })`,
    { mode: 0o700 },
  )
  const catalog = await extensions({ file, directory, agent: 'codex' }, '', () => {})
  assert.deepEqual(
    catalog.items.map((i) => i.name),
    ['test-skill', 'lookup', 'prompts:notes'],
  )
  assert.doesNotMatch(JSON.stringify(catalog), /private|preview only/)
  assert.equal((await codexPrompt('notes')).text, 'preview only $ARGUMENTS')
  await assert.rejects(codexPrompt('../notes'))
})

test('临时文件只在当前执行可见，终止清除，记录不带路径和文件正文', async (t) => {
  const dir = project(t)
  const store = new Store(':memory:', secret())
  let path = ''
  const rt = new Runtime(store, {
    files: { claude: 'offline' },
    roots: [dir],
    run: async (file, p, out, signal) => {
      path = JSON.parse(p.text.split('\n').at(-1)!)[0]
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      )
      return '中止'
    },
  })
  t.after(async () => {
    await rt.shutdown()
    store.db.close()
  })
  const { id } = rt.request({ op: 'spawn', id: 'local', agent: 'claude', directory: dir }) as { id: string }
  const input = {
    op: 'send',
    id,
    text: 'read file',
    documents: [{ session: id, name: 'project.md', data: Buffer.from('CHECK643').toString('base64') }],
  }
  rt.request(input)
  for (let i = 0; i < 50 && !path; i++) await new Promise((r) => setTimeout(r, 20))
  assert.equal(readFileSync(path, 'utf8'), 'CHECK643')
  assert.throws(() => rt.request({ ...input, delivery: 'queue' }))
  rt.request({ op: 'action', id, action: 'abort' })
  for (let i = 0; i < 50 && rt.detail(id).session.thinking; i++) await new Promise((r) => setTimeout(r, 20))
  assert.ok(!existsSync(path))
  assert.doesNotMatch(JSON.stringify(rt.detail(id).messages), /CHECK643|egri-files-/)
})
