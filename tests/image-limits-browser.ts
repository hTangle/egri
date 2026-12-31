// Isolated workbench and Feishu connector. No external credentials or delivery.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import sharp from 'sharp'
import { topicFixture } from './topic-fixture.ts'
import { feishuImages } from '../server/feishu-images.ts'
import { fromFeishu } from '../server/platforms.ts'
import { key } from '../server/store.ts'

const files = []
for (let i = 0; i < 21; i++) {
  const buffer = await sharp(randomBytes(400 * 400 * 3), { raw: { width: 400, height: 400, channels: 3 } })
    .png()
    .toBuffer()
  files.push({ name: 'sample-' + i + '.png', mimeType: 'image/png', buffer })
}
const batch = files.slice(0, 20)
const imageData = batch.map((f) => f.buffer.toString('base64'))
assert.ok(imageData.join('').length > 8 * 1024 * 1024)
let turns = 0
const f = await topicFixture(async (_, p, out) => {
  const expected = turns === 0 ? imageData : [...imageData].reverse()
  const valid = p.images?.length === 20 && p.images.every((img, i) => img.data === expected[i])
  if (!valid) return '图片数量、内容或顺序不符'
  turns++
  out.native(p.nativeId ?? 'images-test')
  out.finish('reply', '收到批次' + turns)
  return undefined
}, 'codex')
const url = await f.app.listen({ host: '127.0.0.1', port: 0 })
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
try {
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1350, height: 890 } })
  page.setDefaultTimeout(12000)
  const issues: string[] = []
  page.on('pageerror', (e) => issues.push(e.name))
  const btn = (name: string) => page.getByRole('button', { name, exact: true })
  const shot = async (name: string) => {
    if (process.env.EGRI_IMAGE_SHOTS)
      await page.screenshot({ path: join(process.env.EGRI_IMAGE_SHOTS, name + '.png') })
  }
  const id = f.create()
  assert.equal((await f.request(f.enable(id))).statusCode, 200)
  await page.goto(url + '/#remote/' + id)
  await page.getByLabel('个人访问密钥').fill(f.token)
  await btn('登录').click()
  const input = page.getByLabel('选择消息附件')
  const draft = page.locator('.picture-draft')
  await input.setInputFiles(batch)
  await draft.getByText(/20 \/ 20 张/).waitFor()
  await input.setInputFiles(files[20])
  await page.getByText('每条消息最多添加 20 张图片', { exact: true }).waitFor()
  assert.equal(await draft.locator('img').count(), 20)
  await page.setViewportSize({ width: 390, height: 844 })
  await draft.locator('.picture-thumbnail').last().click()
  await page
    .getByRole('dialog', { name: '图片预览' })
    .locator('.yarl__slide_current img[alt="图片 20"]')
    .waitFor()
  await page.keyboard.press('Escape')
  const sync = page.getByRole('checkbox', { name: '本条图片也同步到本人飞书话题' })
  await sync.check()
  await page.locator('.composer textarea').fill('检查图片顺序')
  await shot('multi-mobile')
  const box = await btn('发送').boundingBox()
  assert.ok(box && box.y >= 0 && box.y + box.height <= 844)
  await btn('发送').click()
  const answer = (n: number) =>
    page
      .locator('.assistant .answer')
      .filter({ hasText: '收到批次' + n })
      .waitFor()
  await answer(1)
  for (let i = 0; i < 100 && f.sentImages.length !== 20; i++) await delay(25)
  assert.equal(f.sentImages.length, 20)
  assert.ok(f.uploaded.every((buf, i) => buf.equals(batch[i].buffer)))
  const root = f.roots[0].id
  let downloads = 0
  f.hub.readImages = feishuImages(
    {
      get: async (req) => {
        const i = Number(req!.path.file_key.slice(4))
        downloads++
        if (i % 2) await delay(5)
        return {
          headers: {},
          getReadableStream: () => Readable.from([batch[i].buffer]),
          writeFile: async () => {
            throw Error()
          },
        }
      },
    },
    new AbortController().signal,
  )
  const event = fromFeishu(
    {
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: {
        message_type: 'post',
        message_id: key(),
        chat_id: 'oc_private',
        chat_type: 'p2p',
        root_id: root,
        thread_id: 'omt_' + root,
        content: JSON.stringify({
          content: [batch.map((_, i) => ({ tag: 'img', image_key: 'img_' + (19 - i) }))],
        }),
      },
    },
    'bot',
  )!
  await f.hub.inbound(event)
  await f.hub.inbound(event)
  await answer(2)
  assert.equal(downloads, 20)
  assert.equal(turns, 2)
  await page.reload()
  await page.locator('.me .picture-thumbnail').nth(39).waitFor()
  const offsets = await page.locator('.me .picture-strip').evaluateAll((strips) =>
    strips.flatMap((strip) => {
      const ends = new Map<number, number>()
      for (const item of strip.querySelectorAll('.picture-thumbnail')) {
        const { top, right } = item.getBoundingClientRect()
        ends.set(top, right)
      }
      return [...ends.values()].map((right) => strip.getBoundingClientRect().right - right)
    }),
  )
  assert.ok(offsets.length > 2 && offsets.every((offset) => Math.abs(offset) <= 1))
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.setViewportSize({ width: 1350, height: 890 })
  await btn('平台接入').click()
  const limit = page.getByRole('spinbutton', { name: '每条消息的图片上限' })
  assert.equal(await limit.inputValue(), '20')
  await shot('multi-setting')
  await limit.fill('101')
  assert.ok(await btn('保存上限').isDisabled())
  await limit.fill('21')
  await btn('保存上限').click()
  await page.getByText('网页和飞书每条消息最多可添加 21 张图片').waitFor()
  await page.reload()
  await input.setInputFiles(files)
  await draft.getByText(/21 \/ 21 张/).waitFor()
  await btn('平台接入').click()
  await page.setViewportSize({ width: 390, height: 844 })
  await limit.scrollIntoViewIfNeeded()
  assert.equal(await limit.inputValue(), '21')
  const inputBox = await limit.boundingBox(),
    saveBox = await btn('保存上限').boundingBox()
  assert.ok(inputBox && saveBox && Math.abs(inputBox.y - saveBox.y) < 10)
  await shot('multi-setting-mobile')
  await btn('恢复默认').click()
  await btn('保存上限').click()
  await page.getByText('网页和飞书每条消息最多可添加 20 张图片').waitFor()
  assert.equal(f.store.images.limit, 20)
  assert.deepEqual(issues, [])
  assert.equal(f.main.length, 0)
  console.log(
    '浏览器验证通过：20 张大图，21 张拦截、调整并恢复，手机预览及发送，模拟飞书话题双向同步、顺序、去重、刷新保留。',
  )
} finally {
  await browser.close()
  await f.close()
}
