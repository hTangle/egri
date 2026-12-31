import { chromium } from 'playwright-core'
import { existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { setTimeout as wait } from 'node:timers/promises'
import assert from 'node:assert/strict'
import type { TaskRow } from '../server/task-center.ts'

const automatic = process.argv.includes('--automatic')
const complex = process.argv.includes('--complex')
const remote = process.env.EGRI_TASK_HOST
if (complex) assert.ok(automatic && remote, 'Complex fixture requires an isolated live task site')
const dir = process.env.EGRI_TASK_STAGE
const port = Number(process.env.EGRI_TEST_PORT || 0)
if (remote) {
  assert.match(remote, /^[\w.-]+@[\w.-]+$/)
  assert.ok(
    dir &&
      /^\/tmp\/egri-focus\.[a-zA-Z0-9]+$/.test(dir) &&
      Number.isInteger(port) &&
      port > 1024 &&
      port < 65536,
  )
  assert.equal(process.env.EGRI_R15_LIVE, 'deepseek-1214')
}
const child = remote
  ? spawn('ssh', [
      '-T',
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'ExitOnForwardFailure=yes',
      '-o',
      'ServerAliveInterval=15',
      '-L',
      '127.0.0.1:' + port + ':127.0.0.1:' + port,
      remote,
      'cd ' +
        dir +
        ' && PATH="$HOME/.nvm/versions/node/v24.23.0/bin:$HOME/.local/bin:/usr/bin:/bin" EGRI_TEST_PORT=' +
        port +
        ' EGRI_R15_LIVE=deepseek-1214 node tests/task-center-site.ts --live' +
        (automatic ? ' --automatic' : '') +
        (complex ? ' --complex' : ''),
    ])
  : spawn(process.execPath, ['tests/task-center-site.ts', ...(automatic ? ['--automatic'] : [])])
const closed = once(child, 'close')
child.stderr.on('data', (data) => process.stderr.write(data))
const lines = createInterface({ input: child.stdout })
let success = false
let browser
try {
  const { url, id, source, another, token, directory } = await new Promise<{
    url: string
    directory?: string
    id: string
    source: string
    another: string
    token: string
  }>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', () => reject(Error('site stopped')))
    lines.on('line', (line) => {
      if (line.startsWith('READY ')) resolve(JSON.parse(line.slice(6)))
      else if (/^(Verified|DeepSeek 1214 calls|claude model call)/.test(line)) console.log(line)
    })
  })
  browser = await chromium.launch({ channel: existsSync(chromium.executablePath()) ? undefined : 'chrome' })
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1320, height: 850 } })
  page.setDefaultTimeout(remote ? 65000 : 8500)
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.name))
  await page.goto(url + '/#' + source)
  const btn = (name: string) => page.getByRole('button', { name, exact: true })
  const visitNotice = async (label: string) => {
    await btn('任务提醒').click()
    await page.locator('.notice-list button').filter({ hasText: label }).click()
  }
  const send = async (text: string) => {
    const box = page.locator('.composer textarea')
    await box.fill(text)
    await box.press('Enter')
  }
  await page.getByLabel('个人访问密钥').fill(token)
  await btn('登录').click()
  if (automatic) {
    assert.ok(directory)
    const start = Date.now()
    await send(
      complex
        ? '请帮我在 example 项目实现 SQLite 商户结算报表。请先调用 settlement-policy 技能获取业务规则。修改 detail.sql 输出 id,merchant,currency,net,fee,payout，再新建 summary.sql 从 detail 视图按商户币种汇总，输出 merchant,currency,n,net,fee,payout。每个文件只写一条 SELECT，可用 CTE。表结构在 verify 里，只修改这两个 SQL 文件。验证脚本已有执行权限，终端只运行原样的 ./verify 验证，告诉我测试结果。'
        : '请帮我修复 example 项目的税率配置，8% 被算成了 800%。只改 rate.json，把 rate 修正为小数 0.08。改完用 python3 check.py 验证，告诉我结果。',
    )
    const end = Date.now() + 155000
    let approved = 0,
      stage = ''
    for (;;) {
      const rows = (await (await page.request.get(url + '/api/tasks')).json()).items as TaskRow[]
      const w = rows.find((t) => t.kind === 'work')
      if (w && stage !== w.phase) {
        stage = w.phase
        console.log('Automatic', stage, w.tokens)
      }
      if (w?.phase === 'done') break
      if (w?.phase === 'pending') {
        if ((await page.locator('.review-card:visible').count()) === 0) await visitNotice('需要你审批')
        const card = page.locator('.review-card')
        const tool = await card.locator('.review-label code').innerText()
        const raw = (await card.locator('.command-block pre').innerText()).trim()
        const args = raw.startsWith('{') ? JSON.parse(raw) : { command: raw }
        assert.ok(
          complex
            ? ++approved <= 8 &&
                ((tool === 'Skill' && args.skill === 'settlement-policy' && !args.args) ||
                  (tool === 'Bash' &&
                    args.command === './verify' &&
                    Object.keys(args).every((k) => ['command', 'description', 'timeout'].includes(k))) ||
                  (['Edit', 'Write'].includes(tool) &&
                    ['detail.sql', 'summary.sql'].some(
                      (file) => args.file_path === file || args.file_path === directory + '/' + file,
                    )))
            : ++approved <= 3 &&
                ((tool === 'Bash' &&
                  args.command === 'python3 check.py' &&
                  Object.keys(args).every((k) => ['command', 'description', 'timeout'].includes(k))) ||
                  ([directory + '/rate.json', 'rate.json'].includes(args.file_path) &&
                    ((tool === 'Edit' && args.new_string.includes('0.08') && args.new_string.length < 64) ||
                      (tool === 'Write' &&
                        Object.keys(args).every((k) => ['file_path', 'content'].includes(k)) &&
                        /^\s*\{\s*"rate"\s*:\s*0\.08\s*\}\s*$/.test(args.content))))),
          'unrecognized permission ' + tool,
        )
        await btn('允许一次').click()
        // Parallel file edits can replace the approval without hiding the card.
        await page.waitForFunction(
          (before) => {
            const el = document.querySelector('.review-card .command-block pre')
            return !el || (el as HTMLElement).innerText.trim() !== before
          },
          raw,
          { timeout: 5000 },
        )
      }
      if (w?.phase === 'blocked' || Date.now() > end || (!w && Date.now() > end - 110000)) {
        console.log('Automatic stopped', w?.phase, w?.issue)
        throw Error('automatic workflow did not finish')
      }
      await wait(300)
    }
    await page.goto(url + '/#' + source)
    await page.reload()
    await page.locator('.task-response').waitFor()
    const response = await page.locator('.task-response').innerText()
    assert.match(response, complex ? /SETTLE-OK|验证通过|测试通过|结算/ : /8%|0\.08|RATE-OK/)
    assert.doesNotMatch(response, /egri-check|egriTask|\/tmp\//)
    console.log('Verified browser elapsed ms', Date.now() - start)
    if (remote) assert.ok(approved)
    else {
      await page.locator('.task-followup article > button').first().click()
      const details = page.locator('.work-steps')
      await details.getByText('个人助手派发', { exact: true }).waitFor()
      assert.match(await details.innerText(), /输入 50 · 输出 25 · 缓存命中 20（40\.00%）/)
      assert.match(await details.innerText(), /开发及验证/)
      assert.match(await details.innerText(), /输入 100 · 输出 6 · 缓存命中 75（75\.00%）/)
      await page.setViewportSize({ width: 390, height: 844 })
      await details.waitFor()
      assert.ok(await details.evaluate((e) => e.scrollWidth <= e.clientWidth + 1))
    }
    console.log('Verified automatic handoff, verification and original reply; tool approvals', approved)
  } else {
    if (!remote) {
      const text = page.locator('.composer textarea')
      await btn('分析问题').click()
      assert.match(await text.inputValue(), /验证方法/)
      assert.equal(await btn('整理待办').count(), 0)
      // Losing the first request for the dialog chunk must not discard a draft.
      const asset = '**/assets/Manage-*.js*'
      let loads = 0
      await page.route(asset, (route) => (++loads === 1 ? route.abort() : route.continue()))
      await btn('新建会话').first().click()
      const start = page.getByRole('dialog')
      await start.getByText('新建会话', { exact: true }).first().waitFor()
      assert.equal(loads, 2)
      await page.unroute(asset)
      await page.keyboard.press('Escape')
      await start.waitFor({ state: 'hidden' })
      assert.match(await text.inputValue(), /验证方法/)
      await btn('智能体').click()
      await page.locator('.bot-links').waitFor()
      await btn('会话').click()
      await text.waitFor()
      assert.match(await text.inputValue(), /验证方法/)
      await btn('任务提醒').click()
      const follow = page.getByLabel('跟进提醒')
      assert.equal(await follow.inputValue(), '60')
      await Promise.all([
        page.waitForResponse((r) => r.url().endsWith('/task-notices/follow') && r.ok()),
        follow.selectOption('15'),
      ])
      await page
        .locator('[aria-label="跟进提醒"] option[value="15"]:checked')
        .waitFor({ state: 'attached' })
      const mode = page.getByLabel('私聊提醒范围')
      assert.equal(await mode.inputValue(), 'off')
      await mode.selectOption('all')
      await btn('保存设置').click()
      await page.locator('.private-push .between small').getByText('进度、待处理和结果').waitFor()
      await mode.selectOption('off')
      await btn('保存设置').click()
      await page.locator('.private-push .between small').getByText('关闭').waitFor()
      await page.keyboard.press('Escape')
    }
    await send('税率配置错了，8% 被算成 800%，帮我跟踪一下这个修复任务。')
    await page
      .getByText(/已跟踪「/)
      .first()
      .waitFor()
    await page.locator('.task-followup article > button').filter({ hasText: '待安排' }).click()
    const first = page.locator('.task-row').first()
    const search = page.getByLabel('搜索任务')
    if (!remote) {
      await page.locator('.task-detail').getByText('修复税率配置', { exact: true }).waitFor()
      await page.reload()
      await page.locator('.task-center').waitFor()
      assert.equal(await btn('任务中心').getAttribute('aria-current'), 'page')
      assert.ok(await page.locator('.task-shell').evaluate((el) => el.clientWidth >= innerWidth * 0.8))
    }
    await search.fill('税率')
    assert.ok(
      await search.evaluate((el) => {
        const input = el.getBoundingClientRect(),
          container = el.parentElement!.getBoundingClientRect()
        return input.top >= container.top && input.bottom <= container.bottom
      }),
    )
    await search.clear()
    await first.click()
    await btn('取消任务记忆').click()
    await btn('记住任务').click()
    await btn('取消任务记忆').waitFor()
    await btn('暂停跟踪').click()
    await btn('恢复跟踪').click()
    await btn('转到开发会话').click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('目标开发会话').selectOption(id)
    await dialog
      .getByLabel('任务内容')
      .fill(
        '仅使用 Read 和 Edit 将当前目录 rate.json 的 rate 从 8 修正为小数 0.08。不要运行命令，不要修改其他文件。简短说明结果。',
      )
    await btn('放入开发草稿').click()
    const run = async (phase: string) => {
      await page.getByText('交接草稿 · 已保存在本机，尚未执行').waitFor()
      await page.locator('.composer textarea').press('Enter')
      const end = Date.now() + (remote ? 95000 : 10000)
      let approved = false
      while (true) {
        const rows = (await (await page.request.get(url + '/api/tasks')).json()).items as TaskRow[]
        const w = rows.find((t) => t.kind === 'work')
        if (w?.phase === phase) {
          console.log(phase, w.tokens, 'development tokens to date')
          return
        }
        if (w?.phase === 'pending' && !approved) {
          const card = page.locator('.review-card')
          const raw = (await card.locator('.command-block pre').innerText()).trim()
          const args = raw.startsWith('{') ? JSON.parse(raw) : { command: raw }
          assert.ok(
            phase === 'confirm' &&
              (await card.locator('.review-label code').innerText()) === 'Bash' &&
              args.command === 'python3 check.py' &&
              Object.keys(args).every((k) => ['command', 'description', 'timeout'].includes(k)),
            'unexpected approval ' + JSON.stringify(Object.keys(args)),
          )
          await visitNotice('需要你审批')
          await btn('允许一次').click()
          approved = true
        }
        assert.ok(w?.phase !== 'blocked' && Date.now() < end, 'Unexpected state ' + w?.phase)
        await wait(300)
      }
    }
    await run('verify')
    await visitNotice('开发已结束，请验证')
    await page.locator('.work-track [aria-current="step"]').filter({ hasText: '验证' }).waitFor()
    await btn('发起验证').click()
    assert.match(await page.getByLabel('验证要求').inputValue(), /税率/)
    await page
      .getByLabel('验证要求')
      .fill('请用 Bash 仅执行一次 python3 check.py，原样回复实际结果，不要修改文件。')
    await btn('转到开发草稿').click()
    await run('confirm')
    await visitNotice('验证已结束，请核对结果')
    await page.getByText('查看本轮最后答复').click()
    await page.locator('.task-detail pre:visible').filter({ hasText: 'RATE-OK' }).first().waitFor()
    await page.getByLabel('核对结果').fill('税率已校正为 8%，校验通过。')
    await btn('确认验证通过').click()
    await btn('回填并完成').waitFor()
    await page.locator('.task-bell b').waitFor()
    await page.goto(url + '/#' + another)
    await page.reload()
    await page.locator('.thread-bar').getByText('继续跟进').waitFor()
    await send('我跟踪的税率任务现在进度怎么样了？')
    await page
      .getByText(/待回复 · 起草回复/)
      .first()
      .waitFor()
    await btn('任务提醒').click()
    await page.locator('.notice-list button').filter({ hasText: '验证已通过，请核对回复' }).click()
    page.on('dialog', (d) => d.accept())
    assert.match(await page.getByLabel('对外回复草稿').inputValue(), /税率已校正/)
    await page.getByLabel('对外回复草稿').fill('')
    await btn('用核对结果起草回复').click()
    await page.waitForFunction(
      () => !!document.querySelector<HTMLTextAreaElement>('textarea[name=reply]')?.value,
    )
    const responseText = await page.getByLabel('对外回复草稿').inputValue()
    await btn('回传原咨询并完成').click()
    await page.getByText('已回填', { exact: true }).first().waitFor()
    await btn('查看原咨询').click()
    await page.locator('.task-response').waitFor()
    assert.equal(await page.locator('.task-response').textContent(), responseText)
    await page.reload()
    await page.locator('.task-response').waitFor()
    await page.setViewportSize({ width: 390, height: 820 })
    assert.ok(await page.locator('.task-followup').evaluate((el) => el.scrollWidth <= el.clientWidth))
    await page.locator('.task-followup article > button').click()
    await page.getByText('已回填', { exact: true }).first().waitFor()
    await page.setViewportSize({ width: 390, height: 820 })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    await btn('返回任务列表').click()
    await first.waitFor()
    const statusFilters = page.getByRole('navigation', { name: '任务状态' })
    assert.equal(await statusFilters.getByRole('button').count(), 6)
    assert.ok(await statusFilters.evaluate((el) => el.scrollWidth <= el.clientWidth))
    await page.locator('.task-bell b').getByText('1').waitFor()
    await btn('任务提醒').click()
    await page.locator('.notice-list button').filter({ hasText: '已回填，任务完成' }).waitFor()
    await btn('全部已读').click()
    await page.locator('.task-bell b').waitFor({ state: 'detached' })
    await page.reload()
    await btn('任务提醒').click()
    await page.getByText('暂无未读').waitFor()
    await page
      .locator('.notice-list button[data-read="true"]')
      .filter({ hasText: '已回填，任务完成' })
      .waitFor()
    assert.equal(await page.locator('.notice-list button').count(), 1)
    console.log('Verified notifications, cross-session task recall, approval and persistent read receipt')
    if (!remote) {
      // One context goes offline. The other starts a deliberately failing local
      // fixture and must clear its badge when the reconnected client reads it.
      await page.getByRole('dialog').getByTitle('关闭').click()
      const observer = await browser.newPage({
        locale: 'zh-CN',
        storageState: await page.context().storageState(),
      })
      observer.setDefaultTimeout(8000)
      await observer.goto(url + '/#' + another)
      await observer.getByRole('button', { name: '任务提醒' }).waitFor()
      const layout = () =>
        observer
          .locator('.desk')
          .evaluate((el) => [getComputedStyle(el).paddingTop, el.getBoundingClientRect().height])
      const before = await layout()
      await page.context().setOffline(true)
      const response = await observer.request.post(url + '/api/runtime', {
        data: { op: 'send', id, text: 'offline-failure' },
      })
      assert.equal(response.status(), 200)
      await observer.locator('.task-bell b').waitFor()
      assert.equal(await observer.locator('.task-flash').count(), 0)
      assert.deepEqual(await layout(), before)
      await page.context().setOffline(false)
      await visitNotice('开发轮次未完成')
      await observer.locator('.task-bell b').waitFor({ state: 'detached' })
      await observer.close()
      console.log('Verified offline failure recovery and cross-tab read receipt')
    }
  }
  assert.deepEqual(errors, [])
  success = true
} finally {
  child.stdin.end(success ? 'ok\n' : 'stop\n')
  await browser?.close()
  const [code] = await closed
  assert.equal(code, 0)
}
