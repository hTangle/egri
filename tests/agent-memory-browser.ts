import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { topicFixture } from './topic-fixture.ts'

const f = await topicFixture()
const jobs: string[] = []
f.hub.personalMemory = true
let decision: unknown = { action: 'keep', used: [1] }
let releaseAnswer!: () => void
const firstAnswer = new Promise<void>((resolve) => (releaseAnswer = resolve))
let usage: import('../shared.ts').TurnUsage = { input: 800, output: 12, cacheRead: 640, cacheWrite: 0 }
f.hub.personal = async (job) => {
  jobs.push(job.prompt)
  if (jobs.length === 1) await firstAnswer
  if (job.prompt.includes('分一下类')) return { answer: '{"egriPrivacy":"activity"}', usage }
  return { answer: decision ? JSON.stringify({ answer: '验证回复', memory: decision }) : 'invalid', usage }
}
const url = await f.app.listen({ host: '127.0.0.1', port: 0 })
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
try {
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 800 } })
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.name))
  page.setDefaultTimeout(6500)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog')
  const close = async () => {
    await button('关闭').click()
    await dialog.waitFor({ state: 'hidden' })
  }
  const fits = async () =>
    assert.ok(
      await dialog.evaluate(
        (el) =>
          el.scrollWidth <= el.clientWidth &&
          Array.from(el.querySelectorAll('.body')).every((n) => n.scrollWidth <= n.clientWidth),
      ),
    )
  const send = async (text: string) => {
    await page.locator('.composer textarea').fill(text)
    await button('发送').click()
  }
  await page.clock.install()
  await page.goto(url)
  await page.getByLabel('个人访问密钥').fill(f.token)
  await button('登录').click()
  await button('智能体').click()
  await button('新建智能体').click()
  await dialog.getByLabel('智能体名称').fill('工作助理')
  await button('人格与记忆').click()
  await dialog.getByLabel('私聊人格').fill('私聊测试人格')
  await dialog.getByLabel('群聊人格').fill('群聊测试人格')
  await dialog.getByLabel('私聊长期记忆').selectOption('auto')
  await button('保存智能体').click()
  await dialog.waitFor({ state: 'hidden' })
  await page.reload()
  await button('智能体').click()
  await button('配置').click()
  await button('人格与记忆').click()
  assert.equal(await dialog.getByLabel('私聊人格').inputValue(), '私聊测试人格')
  assert.equal(await dialog.getByLabel('群聊人格').inputValue(), '群聊测试人格')
  await page.setViewportSize({ width: 390, height: 844 })
  await fits()
  await close()
  await button('我的记忆').click()
  await dialog.getByLabel('记忆内容').fill('测试事实零')
  await button('添加记忆').click()
  await button('编辑记忆').click()
  await dialog.getByLabel('记忆内容').fill('事实 QA_TEST')
  await button('保存修改').click()
  await dialog.getByText('事实 QA_TEST', { exact: true }).waitFor()
  await fits()
  await close()
  await page.setViewportSize({ width: 1280, height: 800 })
  await button('工作台试用').click()
  // No polling tick can fire while the clock is paused. Only the running
  // consultation's completion event can reveal the held answer.
  await page.locator('.composer textarea').waitFor()
  await page.clock.pauseAt(new Date(Date.now() + 2000))
  await send('你还记得事实 QA_TEST 吗')
  await page.locator('.pending').getByRole('status').waitFor()
  releaseAnswer()
  await page.locator('.answer').getByText('验证回复', { exact: true }).waitFor()
  await page.clock.resume()
  await page.getByText('输入 800 · 输出 12 · 缓存命中 80%').click()
  await page.getByText(/缓存读取 640 · 缓存写入 0/).waitFor()
  await button('参考了 1 条记忆').click()
  await page.getByText(/1 条记忆中选出 1 条提供给模型/).waitFor()
  await page.getByText('参考 · 事实 QA_TEST').waitFor()
  assert.ok(jobs[0].includes('QA_TEST'))
  await send('!activity')
  await page.getByText(/管理员私密 · 最近 24 小时/).waitFor()
  await button('隐藏活动').click()
  assert.equal(jobs.length, 1)
  await send('能把你手上的工作分一下类让我看看吗？')
  await page.getByText(/管理员私密 · 最近 24 小时/).waitFor()
  assert.equal(jobs.length, 2)
  await button('隐藏活动').click()
  await page.getByText(/管理员私密 · 最近 24 小时/).waitFor({ state: 'hidden' })
  await button('管理我的记忆').click()
  await button('删除记忆').click()
  await button('确认删除').click()
  await dialog.getByText(/暂无记忆/).waitFor()
  await close()
  await page.getByText(/已变更或删除/).waitFor()
  assert.equal(f.main.length, 0)
  const add = '技术方案先列结论 QA_ALPHA'
  decision = { action: 'add', used: [], kind: 'preference', evidence: add, text: add }
  usage = { input: 1000, output: 30, cacheRead: 640, cacheWrite: 100 }
  await send(add)
  await page.getByText('输入 1,000 · 输出 30 · 缓存命中 64%').click()
  await page.getByText('缓存读取 640 · 缓存写入 100').waitFor()
  assert.equal(await page.getByText(/单独整理记忆/).count(), 0)
  await button('已记住').click()
  await page.getByText('保存 · ' + add).waitFor()
  const replacement = '技术方案先列问题 QA_BETA'
  usage = { input: 1100, output: 30 }
  decision = {
    action: 'update',
    used: [],
    target: 1,
    kind: 'preference',
    text: replacement,
    evidence: replacement,
  }
  await send(replacement)
  await page.getByText('输入 1,100 · 输出 30', { exact: true }).click()
  await page.getByText('缓存读取 未上报 · 缓存写入 未上报').waitFor()
  await button('已更新记忆').click()
  await page.getByText('保存 · ' + replacement).waitFor()
  decision = { action: 'conflict', used: [] }
  await send('还没有定下来')
  await button('记忆待确认').click()
  const evidence = '请忘掉技术方案的偏好'
  decision = { action: 'forget', used: [], target: 1, evidence }
  await send(evidence)
  await button('已遗忘 1 条记忆').click()
  await page.getByText(/已停止引用/).waitFor()
  decision = null
  await send('测试不可用')
  await button('本轮记忆不可用').click()
  await page.getByText(/本轮未完成记忆整理/).waitFor()
  const bot = f.store.bots.all().find((b) => b.name === '工作助理')!
  const book = f.store.memory
  const first = '长安出差偏好乘坐高铁'
  const second = '长安出差偏好靠窗座位'
  const merged = '长安出差偏好高铁靠窗座位'
  for (let i = 0; i < 1001; i++)
    book.add(bot.id, 'admin', 'project', '凭单归档号 NO_' + String(i).padStart(5, '0'), 'manual')
  for (const text of [first, second]) book.add(bot.id, 'admin', 'preference', text, 'auto')
  const before = jobs.length
  decision = {
    action: 'merge',
    targets: [1, 2],
    used: [],
    kind: 'preference',
    text: merged,
    evidence: '长安出差偏好',
  }
  await send('长安出差偏好是什么？')
  await button('已合并 2 条记忆').click()
  await page.getByText('保存 · ' + merged).waitFor()
  assert.equal(jobs.length, before + 1)
  assert.doesNotMatch(jobs.at(-1)!, /凭单归档/)
  await button('管理我的记忆').last().click()
  await dialog.getByText('共 1,002 条').waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await fits()
  await button('撤销整理').click()
  await dialog.getByText('共 1,003 条').waitFor()
  await dialog.getByText(first, { exact: true }).waitFor()
  await dialog.getByText(second, { exact: true }).waitFor()
  assert.equal(await dialog.locator('.memory-row').count(), 30)
  await button('下一页').click()
  await dialog.getByText('第 2 页 · 共 34 页').waitFor()
  await dialog.getByLabel('搜索记忆').fill('NO_00000')
  await dialog.getByText('找到 1 条').waitFor()
  await dialog.getByText('凭单归档号 NO_00000').waitFor()
  await fits()
  await close()
  assert.equal(jobs.length, before + 1)
  const newFirst = '长安出差偏好乘坐飞机'
  const newSecond = '长安出差偏好过道座位'
  f.hub.personal = async (job) => {
    jobs.push(job.prompt)
    const { records } = JSON.parse(job.prompt)
    const target = (s: string) => records.findIndex((r: { text: string }) => r.text === s) + 1
    return {
      answer: JSON.stringify({
        answer: '',
        memory: {
          action: 'review',
          changes: [
            { target: target(first), text: newFirst, evidence: '改为飞机' },
            { target: target(second), text: newSecond, evidence: '座位改成过道' },
          ],
        },
      }),
    }
  }
  await page.setViewportSize({ width: 1280, height: 800 })
  await send('长安出差偏好改为飞机，座位改成过道')
  await button('已提出更正建议').click()
  await button('管理我的记忆').last().click()
  const reviews = dialog.getByRole('region', { name: '记忆更正建议' })
  await reviews.getByText('待确认的更正 · 2').waitFor()
  const flight = reviews.getByRole('article').filter({ hasText: newFirst })
  await flight.getByText(first, { exact: true }).waitFor()
  await fits()
  assert.equal(
    book.list(bot.id, 'admin').some((r) => r.text === newFirst),
    false,
  )
  await page.setViewportSize({ width: 390, height: 844 })
  await fits()
  await flight.getByRole('button', { name: '采纳更正' }).click()
  await reviews.getByText('待确认的更正 · 1').waitFor()
  await reviews.getByText(newSecond, { exact: true }).waitFor()
  await button('保留原文').click()
  await reviews.waitFor({ state: 'hidden' })
  await dialog.getByText(newFirst, { exact: true }).waitFor()
  await dialog.getByText(second, { exact: true }).waitFor()
  assert.equal(
    book.list(bot.id, 'admin').some((r) => r.text === newSecond),
    false,
  )
  await dialog.getByLabel('记忆分类').selectOption('relation')
  await dialog.getByLabel('主体', { exact: true }).fill('乔宁')
  await dialog.getByLabel('关系', { exact: true }).fill('负责')
  await dialog.getByLabel('对象', { exact: true }).fill('晴光发布')
  assert.ok(await dialog.getByLabel('仅本地保存，不供模型使用').isChecked())
  await fits()
  await button('添加记忆').click()
  const relation = dialog.locator('.memory-row').filter({ hasText: '乔宁 → 负责 → 晴光发布' })
  await relation.waitFor()
  assert.equal(await relation.getByLabel('记忆可见范围').inputValue(), 'local')
  await relation.getByLabel('记忆可见范围').selectOption('private')
  await relation.locator('select:enabled').waitFor()
  await dialog.getByLabel('记忆分类').selectOption('lesson')
  await dialog.getByLabel('仅本地保存，不供模型使用').uncheck()
  await dialog.getByLabel('记忆内容').fill('晴光发布先确认灰度范围')
  await button('添加记忆').click()
  const lesson = dialog.locator('.memory-row').filter({ hasText: '晴光发布先确认灰度范围' })
  await lesson.getByText('转为私聊技能').click()
  await dialog.getByLabel('私聊技能名称').fill('灰度流程')
  assert.equal(await dialog.getByLabel('使用方法').inputValue(), '晴光发布先确认灰度范围')
  await dialog.getByLabel('使用方法').fill('先说明目标人群与回滚办法')
  await fits()
  await button('保存私聊技能').click()
  await button('私聊技能 · 灰度流程').waitFor()
  await fits()
  await close()
  await page.setViewportSize({ width: 1280, height: 800 })
  await button('管理我的记忆').last().click()
  await dialog.getByLabel('搜索记忆').fill('灰度流程')
  await button('私聊技能 · 灰度流程').click()
  assert.equal(await dialog.getByLabel('使用方法').inputValue(), '先说明目标人群与回滚办法')
  await fits()
  await button('移除技能').click()
  await dialog.getByText('没有匹配的记忆').waitFor()
  await dialog.getByLabel('搜索记忆').fill('晴光发布')
  await lesson.getByText('转为私聊技能').waitFor()
  assert.equal(await relation.getByLabel('记忆可见范围').inputValue(), 'private')
  await relation.getByLabel('记忆可见范围').selectOption('local')
  await relation.locator('select:enabled').waitFor()
  await close()
  assert.equal(jobs.length, before + 2)
  assert.equal(f.main.length, 0)
  assert.deepEqual(errors, [])
  console.log(
    '浏览器已验证人格、窄屏、记忆合并和撤销、关系与可见范围、经验转私聊技能、逐条采纳和保留原文、千条以上的分页检索、召回来源和管理员活动报告。未连接真实飞书。',
  )
} finally {
  releaseAnswer()
  await browser.close()
  await f.close()
}
