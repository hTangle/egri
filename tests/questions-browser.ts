// Exercise answer selection, validation and cancellation without a provider.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { chromium } from 'playwright-core'
import { Store, secret } from '../server/store.ts'
import { Hub } from '../server/hub.ts'
import { appFor } from '../server/app.ts'
import { Runtime } from '../server/runtime/manager.ts'
import type { QuestionAnswer } from '../shared.ts'

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-form-')))
const token = secret()
const store = new Store(':memory:', token)
const results: (QuestionAnswer[] | undefined)[] = []
const runtime = new Runtime(store, {
  roots: [dir],
  files: { claude: 'offline' },
  run: async (_, prompt, out, signal) => {
    await new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => resolve(), { once: true })
      const options = [
        {
          label: '松绿（Recommended）',
          description: '使用浅色背景并保留原有布局，适合在移动端和桌面查看预览。',
        },
        { label: '海蓝', description: '提高对比度' },
      ]
      out.question!(
        'key',
        'AskUserQuestion',
        [
          { header: '主题', question: '选择主题色', options, multiSelect: false, custom: true },
          {
            header: '文档',
            question: '需要哪些章节？',
            options: [{ label: '简介' }, { label: '示例' }],
            multiSelect: true,
            custom: true,
          },
          { header: '说明', question: '如何称呼这个版本？', options: [], multiSelect: false, custom: true },
        ],
        (answers) => {
          results.push(answers)
          out.finish('msg', answers ? '已收到选择' : '已跳过提问')
          resolve()
        },
      )
    })
  },
})
const app = appFor(new Hub(store), { runtime })
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
try {
  const base = await app.listen({ host: '127.0.0.1', port: 0 })
  const { id } = runtime.request({
    op: 'spawn',
    id: 'local',
    directory: dir,
    agent: 'claude',
    permission: 'full-access',
    confirmFullAccess: true,
  }) as { id: string }
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1400, height: 910 } })
  page.setDefaultTimeout(6000)
  const send = async (text: string) => {
    const area = page.locator('.composer textarea')
    await area.fill(text)
    await area.press('Enter')
    await page.getByText('等待你的回答').waitFor()
  }
  await page.goto(base + '/#remote/' + id)
  await page.getByLabel('个人访问密钥').fill(token)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  async function verifyLayout() {
    const sizes = await page.locator('.question-option').evaluateAll((labels) =>
      labels.map((label) => {
        const box = label.getBoundingClientRect()
        const field = label.querySelector('input')!.getBoundingClientRect()
        const text = label.querySelector('span')!.getBoundingClientRect()
        return {
          row: box.width,
          control: field.width,
          content: text.width,
          height: box.height,
          left: field.left - box.left,
          gap: text.left - field.right,
        }
      }),
    )
    assert.equal(sizes.length, 4)
    for (const item of sizes) {
      assert.ok(item.control >= 14 && item.control <= 20, JSON.stringify(item))
      assert.ok(item.left <= 18 && item.gap >= 6 && item.content >= item.row - 65, JSON.stringify(item))
      assert.ok(item.height < 160, JSON.stringify(item))
    }
    console.log('问题卡尺寸', page.viewportSize()?.width, sizes[0])
  }
  await send('更新文档')
  await verifyLayout()
  await page.locator('.thread-name').getByText('待回答', { exact: true }).waitFor()
  const submit = page.getByRole('button', { name: '提交回答' })
  assert.ok(await submit.isDisabled())
  assert.equal(await page.getByRole('button', { name: '允许一次' }).count(), 0)
  const request = runtime.approvals(id)[0].id
  const post = (fields: object) =>
    page.evaluate(
      async (body) =>
        (
          await fetch('/api/runtime', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          })
        ).status,
      { id, request, ...fields },
    )
  assert.equal(await post({ op: 'decide', allow: true }), 409)
  assert.equal(await post({ op: 'answer', answers: [{ selected: [4] }] }), 400)
  assert.equal(results.length, 0)
  await page.reload()
  await page.getByRole('radio', { name: /松绿/ }).check()
  await page.getByRole('radio', { name: /海蓝/ }).check()
  assert.ok(!(await page.getByRole('radio', { name: /松绿/ }).isChecked()))
  await page.getByRole('checkbox', { name: '简介' }).check()
  await page.getByRole('checkbox', { name: '示例' }).check()
  await page.getByLabel('自行回答第 3 题').fill('六月版')
  await submit.click()
  await page.getByText('已收到选择', { exact: true }).waitFor()
  assert.equal(await post({ op: 'answer', answers: null }), 409)
  assert.deepEqual(results, [[{ selected: [1] }, { selected: [0, 1] }, { selected: [], text: '六月版' }]])
  await page.setViewportSize({ width: 390, height: 790 })
  await send('再问一次')
  await verifyLayout()
  await page.waitForFunction(() => {
    const form = document.querySelector('.question-card')!.getBoundingClientRect()
    const list = document.querySelector('.stream')!.getBoundingClientRect()
    return form.top >= list.top - 1 && form.top < list.bottom
  })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.getByRole('button', { name: '跳过', exact: true }).click()
  await page.getByText('已跳过提问', { exact: true }).waitFor()
  assert.equal(results.length, 2)
  assert.equal(results[1], undefined)
  assert.equal(runtime.approvals(id).length, 0)
  console.log(
    '问题卡通过，Full Access 仍需本人回答、刷新恢复、审批隔离、单选、多选、补充文字、过期与手机跳过',
  )
} finally {
  await browser.close()
  app.server.closeAllConnections()
  await app.close()
  store.db.close()
  rmSync(dir, { recursive: true, force: true })
}
