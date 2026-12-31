// Run explicitly on an isolated host. The loopback test gateway rejects every model except DeepSeek 1214.
import assert from 'node:assert/strict'
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  readFileSync,
  writeFileSync,
  existsSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { deviceModel } from './device-model.ts'
import { Hub } from '../server/hub.ts'
import { Store, secret } from '../server/store.ts'
import { appFor } from '../server/app.ts'
import { Runtime } from '../server/runtime/manager.ts'

assert.equal(process.env.EGRI_R15_LIVE, 'deepseek-1214')
const browser = await chromium.launch({ executablePath: process.env.EGRI_TEST_CHROMIUM })
const model = 'auto/deepseek-v4.1-flash-1214'
const original = process.env.CLAUDE_CONFIG_DIR
try {
  for (const mode of ['exit', 'restart', 'reject', 'pending', 'full', 'changed']) {
    if (process.argv.length > 2 && !process.argv.slice(2).includes(mode)) continue
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-recovery-check-')))
    const directory = join(dir, 'project')
    mkdirSync(directory)
    const first = 'echo FIRST >> first.txt',
      next = 'echo SECOND >> second.txt'
    const marker = join(directory, 'first.txt'),
      second = join(directory, 'second.txt')
    const token = secret()
    let paused = false,
      release!: () => void,
      id = ''
    const held = new Promise<void>((r) => {
      release = r
    })
    const gateway = await deviceModel(dir, 'claude', 12, 35000, async () => {
      if (!paused && existsSync(marker)) {
        paused = true
        await held
        throw Error('fixture disconnected before upstream')
      }
    })
    process.env.CLAUDE_CONFIG_DIR = join(dir, 'isolated/.claude')
    const launch = async () => {
      const store = new Store(join(dir, 'test.sqlite'), token)
      const runtime = new Runtime(store, { roots: [directory], files: { claude: gateway.cli } })
      const app = appFor(new Hub(store), { runtime, secure: false })
      const url = await app.listen({ host: '127.0.0.1', port: 0 })
      return { app, url, store, runtime }
    }
    let site = await launch()
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1400, height: 960 } })
    page.setDefaultTimeout(8000)
    try {
      id = (
        site.runtime.request({
          op: 'spawn',
          agent: 'claude',
          id: 'local',
          directory,
          model,
          permission: mode === 'full' ? 'full-access' : 'default',
          ...(mode === 'full' ? { confirmFullAccess: true } : {}),
        }) as { id: string }
      ).id
      site.runtime.request({ op: 'rename', id, title: 'Isolated recovery' })
      const details = () => site.runtime.detail(id)
      const count = () =>
        Number(
          site.store.db
            .prepare("SELECT count(*) n FROM calls WHERE session=? AND source='恢复续接'")
            .get(id)?.n,
        )
      const open = async () => {
        await page.goto(site.url + '/#remote/' + id)
        const box = page.locator('.composer textarea')
        await box.waitFor()
        return box
      }
      await page.goto(site.url)
      await page.getByLabel('个人访问密钥').fill(token)
      await page.getByRole('button', { name: '登录', exact: true }).click()
      await page.locator('.composer textarea').waitFor()
      const box = await open()
      await box.fill(
        '在这个临时测试目录按顺序完成两步。每步单独调用一次 Bash，必须等上一步返回成功后再进行下一步。第一步只执行 ' +
          first +
          ' 。第二步只执行 ' +
          next +
          ' 。不要合并命令或改写，不要重复执行。如需验证只用 Read 或 Glob，不用 Bash 检查文件。全部成功仅回答 RECOVERY-OK。拒绝立即停止。',
      )
      await box.press('Enter')
      const deadline = AbortSignal.timeout(65000)
      let stopped = false
      const approvals = new Set<string>()
      while (true) {
        deadline.throwIfAborted()
        const d = details()
        if (stopped && !d.session.thinking) break
        if (
          !stopped &&
          (mode === 'pending'
            ? d.approvals.length
            : paused && d.messages.some((m) => m.step?.status === 'completed' && m.step.command === first))
        ) {
          stopped = true
          const pid = Number(
            site.store.db
              .prepare(
                "SELECT json_extract(json,'$.checkpoint.grant.pid') pid FROM runtime_sessions WHERE id=?",
              )
              .get(id)?.pid,
          )
          assert.ok(pid > 1 && Number.isSafeInteger(pid))
          if (mode !== 'pending') assert.equal(readFileSync(marker, 'utf8'), 'FIRST\n')
          console.log(
            'interrupt',
            mode,
            'snapshots',
            d.messages.map((m) => m.step?.status || m.role),
          )
          if (mode === 'exit' || mode === 'reject') {
            process.kill(pid, 'SIGKILL')
            await sleep(160)
            release()
          } else {
            await page.goto('about:blank')
            await site.app.close()
            site.store.db.close()
            if (mode === 'changed') writeFileSync(marker, 'changed while offline\n')
            release()
            site = await launch()
            await open()
          }
          continue
        }
        for (const a of d.approvals) {
          if (approvals.has(a.id)) continue
          assert.equal(a.tool, 'Bash')
          if (mode === 'full') assert.ok(stopped)
          if (stopped) assert.equal(d.session.runningPermission, 'default')
          assert.equal(JSON.parse(a.args).command, stopped ? next : first)
          approvals.add(a.id)
          const allow = !(mode === 'reject' && stopped)
          await page
            .getByRole('button', { name: allow ? '允许一次' : '拒绝', exact: true })
            .last()
            .click()
          console.log('browser decision', approvals.size, allow)
        }
        if (!stopped && !d.session.thinking && d.messages.length)
          throw Error('ended before interruption: ' + JSON.stringify(d.outcome))
        await sleep(65)
      }
      const d = details(),
        resumes = count()
      assert.equal(d.messages.filter((m) => m.role === 'user').length, 1)
      assert.equal(d.approvals.length, 0)
      if (mode === 'changed') {
        assert.equal(resumes, 0)
        assert.equal(readFileSync(marker, 'utf8'), 'changed while offline\n')
        assert.ok(!existsSync(second))
        assert.equal(d.session.continuation?.state, 'blocked')
        assert.equal(approvals.size, 1)
      } else if (mode === 'pending') {
        assert.equal(resumes, 0)
        assert.ok(!existsSync(marker) && !existsSync(second))
        assert.equal(d.session.continuation?.state, 'blocked')
      } else {
        assert.equal(resumes, 1)
        assert.equal(approvals.size, mode === 'full' ? 1 : 2)
        assert.equal(readFileSync(marker, 'utf8'), 'FIRST\n')
        if (mode === 'reject') {
          assert.ok(!existsSync(second))
          assert.equal(d.session.continuation?.state, 'blocked')
        } else {
          assert.equal(readFileSync(second, 'utf8'), 'SECOND\n')
          assert.match(d.messages.at(-1)!.text, /RECOVERY-OK/)
          assert.equal(d.session.continuation?.state, 'completed')
        }
      }
      await page.reload()
      await page.locator('[data-continuation="' + d.session.continuation!.state + '"]').waitFor()
      gateway.assertUsed()
      console.log(
        'PASS',
        mode,
        'resumes',
        resumes,
        'decisions',
        approvals.size,
        'state',
        d.session.continuation?.state,
      )
    } catch (error) {
      const d = site.runtime.detail(id)
      console.log(
        'diagnostic',
        d.session.continuation,
        d.messages.map((m) => [
          m.role,
          m.step?.name,
          m.step?.status,
          m.role === 'error' ? m.text.slice(0, 100) : null,
        ]),
      )
      throw error
    } finally {
      release()
      await page.close()
      await site.app.close()
      site.store.db.close()
      await gateway.close()
      if (original === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = original
      rmSync(dir, { recursive: true, force: true })
    }
  }
} finally {
  await browser.close()
}
