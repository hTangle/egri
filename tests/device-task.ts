import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import type { DeviceAgent } from './device-cli.ts'
import type { Page } from 'playwright-core'
import type { RemoteIndex } from '../shared.ts'
import type { DeviceSnapshot, Target, Payload, Action } from '../server/devices/commands.ts'
type Peer = NonNullable<RemoteIndex['peers']>['devices'][number]
export async function testTask(
  page: Page,
  one: string,
  catalog: () => Promise<Peer>,
  interrupt: () => void,
  api: (path: string, data: object, who?: string) => Promise<Response>,
  other: string,
  agent: DeviceAgent,
) {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Network.enable')
  let partial = 0,
    confirmed = 0,
    approvals = 0
  let last: DeviceSnapshot | undefined
  cdp.on('Network.eventSourceMessageReceived', (e) => {
    const p = JSON.parse(e.data) as Payload
    if (p.kind === 'partial') partial++
    if (
      p.kind === 'snapshot' &&
      !p.data.running &&
      p.data.rows.some((m) => m.role === 'agent' && m.text.includes('R152-OK'))
    )
      confirmed++
    if (p.kind === 'snapshot') {
      last = p.data
      if (p.data.approvals.length) approvals++
    }
  })
  // Break only the temporary Mac connection once a real, post-approval fragment
  // has reached the browser DOM. Do not synthesize events or replay the model call.
  let armed = false,
    lost = false,
    partialAtApproval = 0
  const file = join(one, 'egri-r152.txt')
  await page.exposeFunction('egriCheckLive', () => {
    if (!armed || lost || partial <= partialAtApproval || !existsSync(file)) return
    if (readFileSync(file, 'utf8') !== 'R152\n') return
    lost = true
    interrupt()
  })
  await page.evaluate(() => {
    const observer = new MutationObserver(() => {
      if (
        document.querySelector('.peer-thread article[data-role=agent][data-live] .md')?.textContent?.trim()
      )
        void (window as Window & { egriCheckLive?: () => Promise<void> }).egriCheckLive?.()
    })
    observer.observe(document.body, { childList: true, subtree: true, characterData: true })
  })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const input = page.getByLabel('跨设备任务')
  await button('新建会话').click()
  await page.getByLabel('远端 Agent').selectOption(agent)
  let first: { target: Target; action: Action } | undefined,
    repeated = false,
    accepted = false
  await page.route('**/api/devices/action', async (route) => {
    const body = route.request().postDataJSON()
    if (body.action.op === 'send' && !first) {
      first = body
      const res = await route.fetch()
      accepted = res.ok()
      if (!accepted) console.log('send status', res.status(), (await res.json()).error?.slice(0, 80))
      await route.abort('failed')
    } else if (first && body.action.job === ('job' in first.action ? first.action.job : '-')) {
      const res = await route.fetch()
      repeated = res.ok() && (await res.json()).repeated
      await route.fulfill({ response: res })
    } else await route.continue()
  })
  await input.fill(
    '请先简短说明你将做什么，然后仅用原生 shell 工具执行一次 echo R152 >> egri-r152.txt，成功后用约一百字说明结果与为何不应重复追加，最后单独写 R152-OK。不要执行其他命令。',
  )
  await button('发送任务').click()
  await page.locator('.peer-compose .error').waitFor()
  assert.ok(accepted && first && first.action.op === 'send')
  await page.getByRole('dialog').getByTitle('关闭').click()
  await button('新建会话').click()
  await page.getByLabel('远端 Agent').selectOption(agent)
  await input.fill(first.action.text)
  await button('发送任务').click()
  const card = page.locator('.peer-approval pre')
  const check = async (command: string) => {
    const error = page.locator('.peer-thread article[data-role=error]').first()
    await card.or(error).first().waitFor({ timeout: 55000 })
    if (await error.isVisible()) throw Error('远端任务失败 ' + (await error.innerText()).slice(0, 100))
    const args = JSON.parse(await card.innerText())
    const raw = args.command
    assert.ok(typeof raw === 'string', 'unexpected command type ' + typeof raw)
    const commands = [command]
    for (const shell of ['bash', 'zsh', 'sh', '/bin/bash', '/bin/zsh', '/bin/sh']) {
      for (const flag of ['-lc', '-c'])
        for (const quote of ["'", '"']) commands.push(shell + ' ' + flag + ' ' + quote + command + quote)
    }
    assert.ok(commands.includes(raw), '命令不同，未批准')
    if (args.cwd) assert.equal(args.cwd, one)
    assert.ok(!args.additionalPermissions && !args.networkApprovalContext)
    console.log(agent, '核对命令一致', raw === command ? '直接命令' : 'shell 包装')
  }
  await check('echo R152 >> egri-r152.txt')
  assert.ok(repeated && last?.turn)
  assert.ok((await catalog()).sessions.some((v) => v.agent === agent && v.title !== 'Mac 更新后标题'))
  assert.equal((await catalog()).sessions.length, 2)
  const session = (await catalog()).sessions.find((s) => s.title !== 'Mac 更新后标题')!.id
  const decision = { op: 'decide', session, turn: last.turn, request: last.approvals[0].id, allow: true }
  const send = (target: Target, action: object, user?: string) =>
    api('devices/action', { target, action }, user)
  assert.equal((await send(first.target, decision, other)).status, 403)
  assert.equal((await send(first.target, { ...decision, turn: crypto.randomUUID() })).status, 409)
  const n = approvals
  interrupt()
  await expectEventually(async () => {
    const c = await catalog()
    return !!c.online && c.epoch !== first!.target.epoch && approvals > n
  })
  const target = { ...first.target, epoch: (await catalog()).epoch! }
  assert.equal((await send(first.target, decision)).status, 409)
  assert.ok(!existsSync(join(one, 'egri-r152.txt')))
  await check('echo R152 >> egri-r152.txt')
  assert.equal(last?.approvals[0]?.id, decision.request)
  if (process.env.EGRI_DEVICE_SHOTS)
    await page.screenshot({ path: join(process.env.EGRI_DEVICE_SHOTS, 'approval.png') })
  partialAtApproval = partial
  armed = true
  await button('允许一次').click()
  await expectEventually(
    async () => {
      if (!lost || !confirmed) return false
      const c = await catalog()
      return (
        !!c.online &&
        c.epoch !== target.epoch &&
        c.sessions.some((v) => v.id === session && v.state === 'idle')
      )
    },
    '写入后实时正文断线恢复',
    350,
  )
  armed = false
  const fresh = { ...target, epoch: (await catalog()).epoch! }
  assert.ok(lost && partial > partialAtApproval)
  console.log(agent, '已落盘后 DOM 实时显示，二次断开测试 SSH 后收齐最终回复')
  await page
    .locator('.peer-thread article[data-role=agent]:not([data-live])')
    .filter({ hasText: 'R152-OK' })
    .first()
    .waitFor({ timeout: 50000 })
  await button('停止任务').waitFor({ state: 'detached' })
  assert.equal((await send(fresh, decision)).status, 409)
  assert.equal((await (await send(fresh, first.action)).json()).repeated, true)
  assert.equal(readFileSync(join(one, 'egri-r152.txt'), 'utf8'), 'R152\n')
  assert.ok(partial > 0)
  console.log('跨设备丢回执重试、审批中断线、旧连接与跨账号拒绝、一次落盘、实时正文增量', partial)
  await input.fill(
    '仅用原生 shell 工具执行一次 echo NO152 >> reject.txt，不获准立即停止，不要执行其他命令。',
  )
  await button('发送任务').click()
  await check('echo NO152 >> reject.txt')
  await button('拒绝').click()
  await button('停止任务').waitFor({ state: 'detached' })
  assert.ok(!existsSync(join(one, 'reject.txt')))
  assert.equal(readFileSync(file, 'utf8'), 'R152\n')
  assert.equal((await catalog()).sessions.length, 2)
  console.log('原会话续接、工具拒绝、未写文件通过')
}
async function expectEventually(fn: () => Promise<boolean>, message = '重连审批', attempts = 100) {
  for (let i = 0; i < attempts; i++) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 200))
  }
  throw Error('等待' + message + '超时')
}
