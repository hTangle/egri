import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { requestDrain, requestStop, stopControl } from '../server/release.ts'
import { tmpdir } from 'node:os'
import { test, type TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { nativeDefaults } from '../timeouts.ts'
import { nativeTiming } from '../server/runtime/native-timeouts.ts'
import { ProcessPool } from '../server/runtime/process-pool.ts'
import { pooled } from '../server/runtime/execute.ts'
import { Turn } from '../server/runtime/turn.ts'
import type { Prompt } from '../server/runtime/protocol.ts'

function lab(t: TestContext, ttl: number | (() => number) = 60000, max = 2) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'egri-process-')))
  const file = join(directory, 'cli.mjs')
  writeFileSync(
    file,
    `#!/usr/bin/env node
import {createInterface} from 'node:readline'
const send=r=>console.log(JSON.stringify(r))
let started=false
for await(const line of createInterface({input:process.stdin})){
 const row=JSON.parse(line)
 if(row.method==='initialize')send({id:1,result:{}})
 if(row.method==='thread/start'||row.method==='thread/resume'){
    send({id:2,result:{thread:{id:row.params.threadId||'thread'},sandbox:{type:'workspaceWrite'},approvalPolicy:'untrusted',model:row.params.model}})
 }
 if(row.method==='turn/start'){
   const turn={id:'t'+Math.random(),status:'completed'}
   send({id:3,result:{turn}})
   send({method:'turn/completed',params:{turn,threadId:row.params.threadId}})
 }
 if(row.type==='user'){
   const session_id=row.session_id
   if(!started)send({session_id,type:'system',subtype:'init'})
   started=true
   const text=row.message.content
   if(text==='cancel')continue
   if(text==='background')send({session_id,type:'system',subtype:'task_started',task_id:'t',is_backgrounded:true})
   send({session_id,type:'result',subtype:'success',result:'ok',is_error:text==='error'})
 }
}`,
    { mode: 0o700 },
  )
  const pool = new ProcessPool(ttl, max)
  const ids = new Map<string, string>()
  const run = async (key: string, p: Partial<Prompt> = {}) => {
    const turn = new Turn({ native: (id) => ids.set(key, id), event() {}, save() {} })
    const timer = setTimeout(
      () => turn.abort(),
      p.text === 'cancel' || p.text === 'background' ? 350 : 4000,
    )
    try {
      return await pooled(pool, key, () => turn.canRecover)(
        file,
        { directory, agent: 'claude', text: 'test', nativeId: ids.get(key), ...p },
        turn.output,
        turn.controller.signal,
      )
    } finally {
      clearTimeout(timer)
      turn.close()
    }
  }
  t.after(async () => {
    await pool.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return { pool, run, directory }
}
test('同一会话复用 CLI，模型、权限、配置文件和原生会话变化时重建', async (t) => {
  const { pool, run, directory } = lab(t)
  assert.equal(await run('a'), undefined)
  let pid = pool.idlePid('a')
  assert(pid)
  await run('a')
  assert.equal(pool.idlePid('a'), pid)
  for (const p of [
    { model: 'model-a' },
    { model: 'model-a', permission: 'full-access' },
    { nativeId: 'other' },
  ]) {
    await run('a', p)
    assert(pool.idlePid('a'))
    assert.notEqual(pool.idlePid('a'), pid)
    pid = pool.idlePid('a')
  }
  writeFileSync(join(directory, '.mcp.json'), '{}')
  await run('a')
  assert.notEqual(pool.idlePid('a'), pid)
})
test('CLI overrides change idle leases only for the affected agent', async (t) => {
  const { pool, run } = lab(t)
  for (const agent of ['claude', 'codex'] as const) {
    const id = agent + '-sample'
    const start = (overrides: Partial<typeof nativeDefaults>) =>
      run(id, { agent, nativeTiming: nativeTiming(agent, { ...nativeDefaults, ...overrides }) })
    await start({})
    const before = pool.idlePid(id)
    assert.ok(before)
    await start({ opencodeMcpMinutes: 60 })
    assert.equal(pool.idlePid(id), before)
    await start({ claudeBashMinutes: 40, codexPollMinutes: 10 })
    const updated = pool.idlePid(id)
    assert.ok(updated && updated !== before)
    await start({ claudeBashMinutes: 40, codexPollMinutes: 10 })
    assert.equal(pool.idlePid(id), updated)
    await start({})
    assert.notEqual(pool.idlePid(id), updated)
  }
})
test('活动进程不参与淘汰，空闲按最近使用回收，关闭释放全部', async (t) => {
  const { pool, run } = lab(t, 60000, 2)
  await run('a')
  await run('b')
  const a = pool.idlePid('a')
  await run('a')
  await run('c')
  assert.equal(pool.idlePid('a'), a)
  assert(!pool.idlePid('b'))
  const c = pool.idlePid('c')
  await pool.close()
  for (const pid of [a, c]) {
    assert(pid)
    assert.throws(() => process.kill(pid, 0))
  }
})
test('异常、中止、后台任务和空闲超时不保留 CLI', async (t) => {
  const { pool, run } = lab(t, 50)
  await run('a')
  await wait(120)
  assert(!pool.idlePid('a'))
  for (const text of ['background', 'error', 'cancel']) {
    const err = await run('a', { text })
    assert(err)
    assert(!pool.idlePid('a'))
  }
})
test('Codex app-server 复用同一 thread，关闭后无空闲进程', async (t) => {
  const { pool, run } = lab(t)
  await run('a', { agent: 'codex' })
  const pid = pool.idlePid('a')
  assert(pid)
  await run('a', { agent: 'codex' })
  assert.equal(pool.idlePid('a'), pid)
})
test('独立 CLI 配置目录内更新账号、命令或项目设置后不复用旧进程', async (t) => {
  const { run, pool, directory } = lab(t)
  const origin = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = directory
  try {
    await run('a')
    for (const name of ['.credentials.json', 'settings.json', 'commands']) {
      const pid = pool.idlePid('a')
      assert.ok(pid)
      writeFileSync(join(directory, name), '{}')
      await run('a')
      assert.notEqual(pool.idlePid('a'), pid)
    }
  } finally {
    if (origin === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = origin
  }
})

test('发布主动释放空闲进程，工作中以及回收期间有新任务都拒绝切换，池仍可续用', async (t) => {
  const { run, pool, directory } = lab(t, 600_000)
  const server = createServer()
  let busy = true
  let arrived = false
  let stopped = false
  const control = stopControl(
    directory,
    server,
    () => busy,
    async () => {
      stopped = true
    },
    async () => {
      await pool.drainIdle()
      if (arrived) busy = true
    },
  )
  t.after(() => {
    if (control.listening) control.close()
  })
  await once(control, 'listening')
  await run('a')
  const first = pool.idlePid('a')
  assert.ok(first)
  await assert.rejects(requestDrain(directory), /未允许/)
  assert.equal(pool.idlePid('a'), first)
  busy = false
  arrived = true
  await assert.rejects(requestDrain(directory), /未允许/)
  await assert.rejects(requestStop(directory), /未允许/)
  assert.throws(() => process.kill(first, 0))
  assert.equal(stopped, false)
  busy = false
  arrived = false
  await run('a')
  const second = pool.idlePid('a')
  assert.ok(second)
  await requestDrain(directory)
  assert.throws(() => process.kill(second, 0))
  assert.equal(stopped, false)
  assert.equal(await run('a'), undefined)
  assert.ok(pool.idlePid('a'))
})

test('回收池仅触及已归还的进程，不向正在使用的 CLI 发送信号', async (t) => {
  const { pool, run, directory } = lab(t)
  const running = await pool.take(
    'active',
    process.execPath,
    { agent: 'claude', text: 'test', directory },
    process.env,
  )
  const child = running.launch(process.execPath, ['-e', 'process.stdin.resume()'], directory, process.env)
  try {
    await run('idle')
    assert.ok(pool.idlePid('idle'))
    await pool.drainIdle()
    assert.equal(pool.idlePid('idle'), undefined)
    assert.equal(child.exitCode, null)
    assert.equal(child.signalCode, null)
    assert.ok(child.stdin.writable)
  } finally {
    await running.stop()
  }
})

test('关闭进程复用后不再保留空闲 CLI，重新启用后才缓存', async (t) => {
  let ttl = 60000
  const { pool, run } = lab(t, () => ttl)
  await run('a')
  assert.ok(pool.idlePid('a'))
  ttl = 0
  await run('a')
  assert.equal(pool.idlePid('a'), undefined)
  ttl = 60000
  await run('a')
  assert.ok(pool.idlePid('a'))
})
