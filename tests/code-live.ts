// An isolated project and a real Claude Code call. No office connections or existing code.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { codeProject } from './code-project.ts'
import { withRuntime } from './runtime-server.ts'

const project = codeProject()
const port = process.env.EGRI_NATIVE_PORT || '43873'
try {
  await withRuntime(project.home, port, [project.directory], async (token) => {
    const browser = await chromium.launch({
      channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
    })
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } })
    const errors: string[] = []
    page.on('pageerror', (err) => errors.push(err.name))
    page.on('request', (req) => {
      if (req.url().includes('/api/bridge')) errors.push('unexpected 远端')
    })
    const btn = (name: string) => page.getByRole('button', { name, exact: true })
    const shot = async (name: string) => {
      if (process.env.EGRI_CODE_SHOTS)
        await page.screenshot({ path: process.env.EGRI_CODE_SHOTS + '/' + name + '.png' })
    }
    page.setDefaultTimeout(9000)
    try {
      await page.goto('http://127.0.0.1:' + port)
      await page.getByLabel('个人访问密钥').fill(token)
      await btn('登录').click()
      await btn('智能体').click()
      await btn('新建智能体').click()
      await page.getByLabel('智能体名称').fill('代码问答助手')
      await btn('保存智能体').click()
      await btn('工作台试用').waitFor()
      await btn('会话').first().click()
      await btn('新建会话').first().click()
      await btn('启动会话').click()
      const input = page.locator('.composer textarea')
      await input.waitFor()
      const original = page.url()
      const target = original.split('#remote/')[1]
      assert.ok(target)
      await btn('更多操作').click()
      await btn('浏览文件').first().click()
      const files = page.locator('button.tool-file')
      const preview = page.locator('pre.tool-code')
      await files.filter({ hasText: 'src' }).click()
      await files.filter({ hasText: 'invoice.ts' }).click()
      await preview.filter({ hasText: 'WORKTREE' }).waitFor()
      await btn('引用路径到对话').click()
      assert.equal((await input.inputValue()).trim(), '@' + project.path)
      await page.locator('.file-tabs').getByText('Git').click()
      await files.filter({ hasText: '已暂存' }).click()
      await preview.filter({ hasText: 'STAGED' }).waitFor()
      assert.ok((await preview.innerText()).includes(project.marker))
      await btn('返回上一级').click()
      await files.filter({ hasText: '未暂存' }).click()
      await preview.filter({ hasText: 'WORKTREE' }).waitFor()
      assert.ok(!(await preview.innerText()).includes(project.marker))
      await shot('git')
      console.log('原生开发会话已验证工作区文件、引用路径和两种 Git 差异')
      await btn('请个人助手分析').click()
      const manage = page.locator('.composer .code-access')
      const snapshot = page.locator('.code-preview')
      await snapshot.filter({ hasText: project.marker }).waitFor()
      assert.doesNotMatch(await snapshot.innerText(), /STAGED|WORKTREE|UNSELECTED/)
      assert.ok(await page.getByRole('checkbox', { name: /invoice\.ts/ }).isChecked())
      await shot('assign')
      await btn('授权并新建对话 1 个文件').click()
      await page.getByRole('dialog').waitFor({ state: 'detached' })
      await manage.filter({ hasText: project.sha.slice(0, 8) }).waitFor()
      assert.equal(await input.inputValue(), '')
      assert.equal(await page.locator('.assistant').count(), 0)
      await input.fill(
        '请给出 lookupInvoice 返回的完整代号，随后注明文件路径和返回语句的行号。请勿使用工具。',
      )
      await btn('发送').click()
      const evidence = page.locator('.code-evidence')
      await page.locator('.answer,.turnerror').first().waitFor({ timeout: 135000 })
      assert.ok(
        (await page.locator('.answer,.turnerror').first().innerText()).includes(project.marker),
        '回答未包含授权版本的随机代号',
      )
      assert.equal(await evidence.locator('button').count(), 1)
      await evidence.getByRole('button', { name: /invoice\.ts/ }).click()
      await evidence.locator('pre').filter({ hasText: project.marker }).waitFor()
      assert.doesNotMatch(await evidence.innerText(), /WORKTREE|STAGED|UNSELECTED/)
      await shot('answer')
      const assistant = page.url()
      await page.setViewportSize({ width: 390, height: 844 })
      assert.equal(await page.locator('.composer .run-mode').count(), 0)
      await btn('新建开发会话').click()
      const start = page.getByRole('dialog')
      await start.getByRole('combobox', { name: '权限模式', exact: true }).waitFor()
      await start.getByRole('combobox', { name: '模型', exact: true }).waitFor()
      await btn('关闭').click()
      await start.waitFor({ state: 'detached' })
      await btn('转到开发').click()
      await page.getByLabel('目标开发会话').selectOption(target)
      assert.ok((await page.getByLabel('答复内容').inputValue()).includes(project.marker))
      await page.getByLabel('答复内容').fill('请核对发票的查询逻辑')
      await btn('追加到草稿').click()
      await page.waitForURL(original)
      await page.getByRole('dialog').waitFor({ state: 'detached' })
      await input.waitFor()
      assert.equal(
        (await input.inputValue()).trim().replace(/\s+/g, ' '),
        '@' + project.path + ' 请核对发票的查询逻辑',
      )
      assert.equal(await page.locator('.assistant,.follow-ups').count(), 0)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      console.log('移动端从项目答疑回到原开发会话，引用路径保留，编辑后的答复停留在草稿')
      await page.goto(assistant)
      await manage.waitFor()
      await page.goto(original)
      await input.waitFor()
      await page.locator('.composer .run-model').filter({ hasText: '默认模型' }).waitFor()
      await page.locator('.composer .run-mode').waitFor()
      assert.ok((await input.inputValue()).includes('请核对发票的查询逻辑'))
      await page.goto(assistant)
      await manage.waitFor()
      project.commit()
      await page.reload()
      await evidence.locator('button').click()
      await evidence.locator('pre').filter({ hasText: project.marker }).waitFor()
      await shot('mobile')
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      await manage.click()
      await page.getByText(/对话仍使用原版本/).waitFor()
      await shot('revoke')
      await btn('撤销授权').click()
      await btn('确认撤销').click()
      await evidence.getByText(/授权已变更/).waitFor()
      assert.ok(await evidence.locator('button').isDisabled())
      assert.equal(await evidence.locator('pre').count(), 0)
      await manage.click()
      await btn('预览 other.ts').click()
      await snapshot.filter({ hasText: 'UNSELECTED' }).waitFor()
      await page.getByRole('checkbox', { name: /other\.ts/ }).check()
      await btn('确认授权 1 个文件').click()
      await manage.filter({ hasText: '1 个文件' }).waitFor()
      assert.ok(await evidence.locator('button').isDisabled())
      assert.deepEqual(errors, [])
      console.log('Claude Code 依据选定提交回答了随机代号，出处、重载、提交更新、移动端撤销均通过')
    } catch (e) {
      if (await btn('智能体').first().isVisible()) await shot('failure')
      throw e
    } finally {
      await browser.close()
    }
  })
} finally {
  project.dispose()
}
