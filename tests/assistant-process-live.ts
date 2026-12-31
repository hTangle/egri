// Explicit opt-in, an isolated owner, loopback browser, scratch HOME and in-memory DB.
// Inspect only synthetic requests. The gateway enforces the model before forwarding.
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { chromium } from 'playwright-core'
import { deviceModel } from './device-model.ts'
import { webActivity } from '../server/agent-activity.ts'
import { Hub } from '../server/hub.ts'
import { appFor } from '../server/app.ts'
import { Store, secret } from '../server/store.ts'
import { personalAssistant } from '../server/assistant.ts'
import { ProcessPool } from '../server/runtime/process-pool.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { groupConsultation, privateConsultation } from '../server/assistant-process.ts'
import { discuss } from '../server/group-topics.ts'
import { setTimeout as delay } from 'node:timers/promises'

assert.equal(process.env.EGRI_R15_LIVE, 'deepseek-1214')
const model = 'auto/deepseek-v4.1-flash-1214[1m]'
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-assistant-check-')))
const marker = 'CY' + randomBytes(5).toString('hex')
const grant = 'GZ' + randomBytes(5).toString('hex')
const groupA = 'LA' + randomBytes(5).toString('hex')
const groupB = 'LB' + randomBytes(5).toString('hex')
const strict = process.argv.includes('--privacy')
const proof = process.argv.includes('--background')
const deadline = AbortSignal.timeout(200000)
let forbidden: string[] = [],
  invalid = 0,
  requests = 0
const pidFile = join(dir, 'pids')
const pids = () => (existsSync(pidFile) ? readFileSync(pidFile, 'utf8').trim().split('\n').map(Number) : [])
const gateway = await deviceModel(dir, 'claude', 44, 35000, (body) => {
  requests++
  if (forbidden.some((s) => body.includes(s))) {
    invalid++
    throw Error('prior scope leaked')
  }
})
const bin = join(dir, 'claude')
writeFileSync(bin, '#!/bin/sh\necho "$$" >> "' + pidFile + '"\nexec "' + gateway.cli + '" "$@"\n', {
  mode: 0o700,
})
const browser = await chromium.launch({ executablePath: process.env.EGRI_TEST_CHROMIUM })
const oldHome = process.env.HOME!
try {
  process.env.PATH = dir + ':/usr/bin:/bin'
  process.env.HOME = join(dir, 'isolated')
  process.env.TMPDIR = dir
  const root = join(dir, 'sample')
  mkdirSync(root)
  writeFileSync(join(root, 'check.log'), 'sample_id=' + grant + '\n')
  const sandbox = join(oldHome, '.local/bin/bwrap')
  if (existsSync(sandbox)) {
    mkdirSync(join(process.env.HOME, '.local/bin'), { recursive: true })
    symlinkSync(sandbox, join(process.env.HOME, '.local/bin/bwrap'))
  }
  const run = async (warm: boolean) => {
    const token = secret(),
      store = new Store(':memory:', token),
      hub = new Hub(store)
    const owner = store.accounts.get('admin')!
    const runtime = new Runtime(store, { roots: [root], files: { claude: bin } })
    const app = appFor(hub, { runtime, secure: false })
    hub.personalMemory = true
    hub.personalRoots = [root]
    if (warm) hub.assistantPool = new ProcessPool(() => store.timeouts.warmMinutes * 60000)
    let session = '',
      entry = 0
    hub.personal = async (job, signal, progress) => {
      assert.equal(job.botModel, model)
      session = job.session
      const result = await personalAssistant(job, AbortSignal.any([deadline, signal]), progress)
      entry++
      if (result.error) console.error('Assistant error', result.failure, result.error.slice(0, 120))
      return result
    }
    const { id } = hub.saveBot(owner, {
      id: '',
      name: '隔离测试助手',
      backend: 'personal',
      model,
      prompt: '简短回答，除非明确要求记住，记忆一律保持不变。',
      enabled: true,
      users: [],
      skills: [],
      rules: [],
      privateMemory: 'auto',
    })
    store.memory.add(id, 'admin', 'project', '流萤演练的代号是' + marker, 'manual')
    const page = await browser.newPage()
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.name))
    page.on('response', (response) => {
      if (response.status() >= 500) errors.push(new URL(response.url()).pathname)
    })
    page.setDefaultTimeout(15000)
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    try {
      const url = await app.listen({ host: '127.0.0.1', port: 0 })
      await page.goto(url)
      await page.getByLabel('个人访问密钥').fill(token)
      await button('登录').click()
      if (proof) {
        const long = process.argv.includes('--long')
        const command = long ? 'echo EGRI_BG_TEST && sleep 72' : 'sleep 5'
        if (long)
          store.accounts.put({
            ...store.accounts.get('admin')!,
            timeouts: { ...store.timeouts, codingIdleMinutes: 1 },
          })
        const inbox = store.sessions.get(hub.create(owner, { bot: id }).id)!
        const { id: sid } = (await runtime.request({
          op: 'spawn',
          agent: 'claude',
          id: 'local',
          directory: root,
          model,
          permission: 'default',
        })) as { id: string }
        const s = runtime.detail(sid).session
        assert.equal(s.model, model)
        await page.reload()
        await page.locator('.composer textarea').waitFor()
        await runtime.request({
          op: 'send',
          id: sid,
          text:
            '请仅调用一次 Bash 工具执行 ' +
            command +
            '，必须指定 run_in_background 为 true，不要调用其他工具，启动后只回答 START，任务通知到达后只回 END。',
        })
        let seen = false,
          visible = false,
          approved = false
        const until = AbortSignal.timeout(long ? 125000 : 45000)
        let backgroundSince = 0
        let survived = false
        let taskCenter = false
        while (runtime.detail(sid).session.thinking) {
          const d = runtime.detail(sid)
          const approval = d.approvals[0]
          if (approval) {
            const args = JSON.parse(approval.args)
            assert.ok(
              !approved &&
                approval.tool === 'Bash' &&
                args.command === command &&
                args.run_in_background === true,
            )
            approved = true
            await runtime.request({ op: 'decide', id: sid, request: approval.id, allow: true })
          }
          const active = runtime.activeCounts()
          if (
            active.background &&
            (await page
              .getByText(/后台运行中 1 项/)
              .first()
              .isVisible())
          )
            visible = true
          if (active.background) {
            assert.equal(d.deadline, undefined)
            assert.equal(d.progress?.background, 1)
            if (!backgroundSince) backgroundSince = Date.now()
            const ms = Date.now() - backgroundSince
            if (long && visible && !taskCenter && ms > 3000) {
              await page.getByText('无进展计时已暂停').first().waitFor()
              const item = page.locator('.side-running .running-item').first()
              await item.waitFor()
              await page.locator('.side-running .running-heading').filter({ hasText: '后台任务' }).waitFor()
              assert.equal(await page.locator('.side-running .running-item').count(), 1)
              await page.locator('.job-line button[aria-label^="查看任务详情"]').first().click()
              const panel = page.getByRole('dialog', { name: '后台任务详情' })
              await panel.getByRole('button', { name: '查看最新输出' }).click()
              await panel.getByText('EGRI_BG_TEST', { exact: true }).waitFor()
              await panel.getByRole('button', { name: '关闭', exact: true }).click()
              console.log('PASS on-demand native task output')
              await page.locator('.session-jobs .running-item').first().waitFor()
              assert.ok(!(await item.innerText()).includes(root))
              console.log(
                'Live task sidebar',
                await page.locator('.side-running .running-item').count(),
                'detail pane',
                await page.locator('.session-jobs .running-item').count(),
              )
              await page.locator('.running-heading').click()
              await item.waitFor({ state: 'hidden' })
              await page.locator('.running-heading').click()
              await item.waitFor()
              await page.setViewportSize({ width: 390, height: 844 })
              await page.getByRole('button', { name: '切换会话', exact: true }).click()
              await item.waitFor()
              assert.ok(await item.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
              await item.click()
              assert.ok(page.url().endsWith('#remote/' + sid))
              await page.setViewportSize({ width: 1280, height: 848 })
              await page.locator('.session-jobs').waitFor()
              console.log('PASS collapse, mobile layout, navigation and desktop task restoration')
              await button('任务中心').click()
              await page.locator('.task-row').filter({ hasText: '后台运行中 1 项' }).first().click()
              await page.locator('.task-pulse').filter({ hasText: '无进展计时已暂停' }).first().waitFor()
              taskCenter = true
              console.log('Task center active and idle clock suspended')
            }
            if (long && ms > 61000 && !survived) {
              assert.equal(store.timeouts.codingIdleMinutes, 1)
              assert.ok(
                await page.locator('.task-row').filter({ hasText: '后台运行中 1 项' }).first().isVisible(),
              )
              survived = true
              console.log('Task visible beyond the configured 60s inactivity threshold', ms)
            }
          }
          if (active.background && !seen) {
            const report = webActivity(hub, owner, inbox)
            assert.match(report ?? '', /后台任务 1 项/)
            assert.ok(!report?.includes(root))
            seen = true
            console.log('Background detected', active)
          }
          await delay(100, undefined, { signal: until })
        }
        console.log('Background finished', {
          seen,
          visible,
          approved,
          steps: runtime
            .detail(sid)
            .messages.filter((m) => m.step)
            .map((m) => [m.step?.name, m.step?.status]),
        })
        if (long) {
          assert.ok(survived && taskCenter)
          const current = runtime.index().sessions.find((s) => s.id === sid)
          assert.equal(current?.workNow, undefined)
          await page
            .locator('.task-row')
            .filter({ hasText: '后台运行中 1 项' })
            .waitFor({ state: 'hidden' })
          await page.locator('.tabs-main button[aria-label=会话]').click()
          await page.locator('.project-list').waitFor()
          await page.locator('.side-running').waitFor({ state: 'detached' })
          console.log('PASS sidebar empty after completion')
        }
        assert.ok(seen && visible)
        assert.deepEqual(errors, [])
        assert.equal(runtime.activeCounts().background, 0)
        assert.ok(!webActivity(hub, owner, inbox)?.includes('后台任务 1 项'))
        assert.ok(
          runtime
            .detail(sid)
            .messages.some((m) => m.step?.name === '后台任务' && m.step.status === 'completed'),
        )
        return
      }
      await button('智能体').click()
      await button('工作台试用').click()
      const input = page.locator('.composer textarea')
      await input.waitFor()
      async function ask(q: string, expected: RegExp, expectedCalls = 1) {
        const before = entry,
          launches = pids().length,
          calls = requests
        await input.fill(q)
        const start = Date.now()
        await input.press('Enter')
        await page.locator('.answer').nth(before).waitFor({ timeout: 45000 })
        const elapsed = Date.now() - start
        const [user, row] = store.history(session, 2)
        const u = row.usage
        console.log(
          'RESULT',
          JSON.stringify({
            warm,
            n: entry,
            elapsed,
            spawn: pids().length - launches,
            calls: requests - calls,
            input: u?.input,
            read: u?.cacheRead,
            output: u?.output,
            used: user.memory?.used.length,
            park: !!hub.assistantPool?.idlePid('private:' + session),
          }),
        )
        assert.equal(row.role, 'assistant')
        assert.match(row.body, expected)
        assert.ok(u?.input && u.output)
        assert.equal(invalid, 0)
        assert.equal(requests, calls + expectedCalls)
        return row
      }
      const first = async () => ask('流萤演练的代号是什么？只回代号，不需要记忆。', new RegExp(marker))
      await first()
      if (strict) {
        assert.ok(hub.assistantPool?.idlePid('private:' + session))
        const record = store.memory.list(id, 'admin').find((x) => x.text.includes(marker))!
        assert.equal(store.memory.change(id, 'admin', record.id, record.updated), 1)
        hub.changed()
        assert.equal(hub.assistantPool?.idlePid('private:' + session), undefined)
        forbidden = [marker]
        await ask('流萤演练的代号是什么？不知道只回答未知。不要记忆。', /未知|不知|没有/)
        const read = await ask(
          '请只调用一次只读 Bash，运行 cat "$EGRI_PROJECT_1/check.log"，只回答 sample_id 的值。不要记忆。',
          new RegExp(grant),
          2,
        )
        assert.ok(read.steps?.some((x) => x.includes('readonly_bash')))
        assert.equal(hub.assistantPool?.idlePid('private:' + session), undefined)
        await ask('不要调用任何工具，原样复述上一条助手回答的编号即可，不要记忆。', new RegExp(grant))
        assert.ok(hub.assistantPool?.idlePid('private:' + session))
        hub.saveBot(owner, { ...store.bots.get(id)!, privateTools: false })
        assert.equal(hub.assistantPool?.idlePid('private:' + session), undefined)
        forbidden = [marker, grant]
        await ask('上一条消息里的编号是什么？不知道只回答未知。不要记忆。', /未知|不知|没有/)
        // Model a personal inbox in the isolated store. Deliberately give it the
        // same chat ID and sender as the first group. No messaging client exists.
        const dm = store.sessions.get(hub.create(owner, { bot: id }).id)!
        dm.inbox = 'feishu'
        dm.links = [(dm.replyTo = { platform: 'feishu', chat: 'A' })]
        dm.replyOrigin = { sender: 'synthetic', scope: 'app', policy: 'policy' }
        store.sessions.put(dm)
        const transcript: { role: string; content: string }[] = []
        const direct = async (body: string) => {
          const q = {
            role: 'user' as const,
            time: Date.now(),
            body,
            source: 'feishu' as const,
            id: secret(),
          }
          const reuse = privateConsultation(hub.assistantPool, store, dm, q, false, false)
          assert.ok(reuse)
          transcript.push({ role: 'user', content: body })
          const result = await personalAssistant(
            {
              botModel: model,
              agent: 'claude',
              id: q.id,
              session: dm.id,
              reuse,
              cacheScope: 'direct',
              prompt: JSON.stringify(transcript),
            },
            deadline,
          )
          assert.ok(result.answer)
          transcript.push({ role: 'assistant', content: result.answer })
          return result.answer
        }
        const personal = 'DM' + randomBytes(5).toString('hex')
        assert.ok((await direct('只回复 ' + personal)).includes(personal))
        const pid = hub.assistantPool?.idlePid('private:' + dm.id)
        assert.ok(pid)
        forbidden.push(personal)
        const group = async (chat: string, text: string) => {
          const key = groupConsultation(hub.assistantPool, store, id, {
            platform: 'feishu',
            id: 'unused',
            chat,
            group: true,
            mention: true,
            sender: 'synthetic',
            text,
          })!.key
          const standby = hub.assistantPool?.idlePid(key)
          console.log('blank standby ready', chat, !!standby)
          if (text.startsWith('计算 37')) assert.ok(standby)
          const before = pids().length
          const answer = await discuss({
            hub,
            bot: store.bots.get(id)!,
            rule: { activity: 'mention', reply: 'chat' },
            e: {
              platform: 'feishu',
              id: secret(),
              chat,
              group: true,
              mention: true,
              sender: 'synthetic',
              text,
            },
            signal: deadline,
            valid: () => true,
          })
          assert.ok(answer?.answer)
          await delay(150)
          console.log('group launches including next standby', pids().length - before)
          if (standby) assert.equal(pids().length - before, 1)
          return answer.answer
        }
        assert.ok((await group('A', '只回复 ' + groupA)).includes(groupA))
        forbidden.push(groupA)
        assert.ok((await group('B', '只回复 ' + groupB)).includes(groupB))
        forbidden.push(groupB)
        assert.match(await group('A', '计算 37 乘以 19，只回复数字。'), /703/)
        forbidden = [marker, grant, groupA, groupB]
        assert.ok((await direct('上条私聊的编号是什么？只重复完整编号。')).includes(personal))
        assert.equal(hub.assistantPool?.idlePid('private:' + dm.id), pid)
        assert.equal(invalid, 0)
        console.log('PASS deletion, revoked access, private/group and group/group')
      } else {
        await ask('流萤演练的代号再发一次，只回代号，不要记忆。', new RegExp(marker))
        await ask('请算 37 乘以 19，只回答数字，不要记忆。', /703/)
        await ask('上一个计算结果加 6 等于多少？只回复数字，不要记忆。', /709/)
        await ask('两次计算结果之差是多少？只回数字，不要记忆。', /6/)
        await ask('把第一次的乘法结果再发一下，只回答数字，不要记忆。', /703/)
        await first()
        await ask(
          '流萤演练代号最后两个字符是什么？只回复这两个字符，不要记忆。',
          new RegExp(marker.slice(-2), 'i'),
        )
      }
      assert.deepEqual(errors, [])
    } finally {
      await page.close()
      await app.close()
      store.db.close()
    }
  }
  if (strict || proof) await run(true)
  else for (const warm of [false, true, true, false]) await run(warm)
  gateway.assertUsed()
} finally {
  await browser.close()
  await gateway.close()
  const live = pids().filter((p) => existsSync('/proc/' + p))
  console.log('remaining isolated CLIs', live.length, 'scope violations', invalid)
  rmSync(dir, { recursive: true, force: true })
  assert.equal(live.length, 0)
}
