import test from 'node:test'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawn, execFileSync } from 'node:child_process'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { Store, secret } from '../server/store.ts'
import { Hub } from '../server/hub.ts'
import { appFor } from '../server/app.ts'

async function until(check: () => boolean) {
  const start = Date.now()
  while (!check()) {
    await wait(100)
    if (Date.now() - start > 15000) throw new Error('执行端未在 15 秒内就绪')
  }
}
test('真实 HTTP 执行端 + CLI 替身 + Git 临时项目，验证写入、差异、续接与停止', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'egri-test-'))
  const project = join(dir, 'workspace')
  mkdirSync(project)
  execFileSync('git', ['init', '-q', project])
  writeFileSync(join(project, 'a.txt'), 'initial\n')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project })
  git('add', 'a.txt')
  git('-c', 'user.email=worker@example.com', '-c', 'user.name=Test', 'commit', '-qm', 'init')
  writeFileSync(
    join(dir, 'codex'),
    `#!/usr/bin/env node
const fs=require('node:fs')
if(process.argv.includes('--version')) process.exit(0)
if(process.argv.includes('debug')){
  console.log(JSON.stringify({models:[{visibility:'list',slug:'test-codex',supported_reasoning_levels:[{effort:'high'},{effort:'low'}]}]}))
  process.exit(0)
}
const prompt=fs.readFileSync(0,'utf8')
fs.appendFileSync('../runs.jsonl',JSON.stringify({args:process.argv.slice(2),prompt})+'\\n')
if(process.env.DEV_WORKER_KEY||process.env.ADMIN_KEY)process.exit(1)
console.log(JSON.stringify({type:'thread.started',thread_id:'thread-7'}))
console.log(JSON.stringify({type:'item.started',item:{type:'command_execution'}}))
if(prompt==='slow'){
  setTimeout(()=>fs.writeFileSync('unexpected','not cancelled'),10000)
}else{
  const resumed=process.argv.includes('resume')&&process.argv.includes('thread-7')
  fs.writeFileSync('a.txt',prompt+'\\n')
  fs.writeFileSync('new.txt','added\\n')
  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:resumed?'resumed':'done'}}))
}
`,
    { mode: 0o755 },
  )
  const dev = secret()
  const hub = new Hub(new Store(':memory:', secret()))
  const app = appFor(hub, { dev, bot: secret() })
  const url = await app.listen({ port: 0, host: '127.0.0.1' })
  const child = spawn(process.execPath, ['server/worker.ts'], {
    env: {
      PATH: dir + ':' + process.env.PATH,
      HOME: dir,
      DEV_WORKER_KEY: dev,
      EGRI_URL: url,
      PROJECTS: project,
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  t.after(async () => {
    child.kill()
    await app.close()
    hub.store.db.close()
  })
  const admin = hub.store.accounts.get('admin')!
  await until(() => Boolean(hub.workers.dev))
  assert.equal(hub.view(admin).models.codex?.[0].id, 'test-codex')
  const s = hub.create(admin, {
    agent: 'codex',
    project: 'workspace',
    settings: { model: 'test-codex', effort: 'low' },
  })
  const current = () => hub.get(admin, s.id)
  hub.post(s, 'updated')
  await until(() => !current().job)
  assert.equal(readFileSync(join(project, 'a.txt'), 'utf8'), 'updated\n')
  assert.equal(current().changes.length, 2)
  assert.match(current().changes[0].patch, /\+updated/)
  hub.update(current(), {
    settings: { model: 'custom/model:2', effort: 'high', instructions: '用中文答复' },
  })
  hub.post(current(), 'followup')
  await until(() => !current().job)
  assert.equal(hub.store.history(s.id).at(-1)?.body, 'resumed')
  const [first, second] = readFileSync(join(dir, 'runs.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.deepEqual(first.args.slice(-5), [
    '--model',
    'test-codex',
    '-c',
    'model_reasoning_effort="low"',
    '-',
  ])
  assert.deepEqual(second.args.slice(-7), [
    'resume',
    '--model',
    'custom/model:2',
    '-c',
    'model_reasoning_effort="high"',
    'thread-7',
    '-',
  ])
  assert.equal(second.prompt, '会话指令\n用中文答复\n\n本次请求\nfollowup')
  hub.update(current(), { settings: { instructions: '' } })
  hub.post(current(), 'slow')
  await until(() => current().progress.length > 0)
  hub.stop(current())
  hub.post(current(), 'next')
  await until(() => !current().job)
  assert.equal(hub.store.history(s.id).at(-1)?.body, 'resumed')
  assert.equal(readFileSync(join(project, 'a.txt'), 'utf8'), 'next\n')
})
