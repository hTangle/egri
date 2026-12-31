// All transport and credentials are local fixtures. --live-codex sends only generated digits to the selected CLI.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { randomInt } from 'node:crypto'
import { Readable } from 'node:stream'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import sharp from 'sharp'
import { topicFixture } from './topic-fixture.ts'
import { execute } from '../server/runtime/execute.ts'
import { selectCodex } from '../server/local-codex.ts'
import { feishuImages } from '../server/feishu-images.ts'
import { fromFeishu } from '../server/platforms.ts'
import { key } from '../server/store.ts'

const live = process.argv.includes('--live-codex')
const prompt =
  '请只回答本次附图中出现的六位数字，禁止使用工具。' + (live ? '' : '请按从左到右的顺序读取图片中的数字。')
async function makeImage() {
  const code = String(randomInt(100000, 1000000))
  const buffer = await sharp(
    Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="500" height="155"><rect width="100%" height="100%" fill="white"/><text x="50%" y="115" text-anchor="middle" font-size="100" font-family="Helvetica" fill="#02375e">' +
        code +
        '</text></svg>',
    ),
  )
    .png()
    .toBuffer()
  return { code, buffer }
}
const first = await makeImage()
const second = await makeImage()
const f = await topicFixture(async (_, p, out, signal) => {
  if (live)
    return execute(
      selectCodex(process.env.PATH ?? '', process.env.EGRI_CODEX_BIN).file ?? 'codex',
      { ...p, permission: 'read-only' },
      out,
      AbortSignal.any([signal, AbortSignal.timeout(60000)]),
    )
  assert.equal(p.images?.length, 1)
  const bytes = Buffer.from(p.images[0].data, 'base64')
  const image = await sharp(bytes).raw().toBuffer()
  const expected = (await sharp(first.buffer).raw().toBuffer()).equals(image) ? first : second
  assert.deepEqual(image, await sharp(expected.buffer).raw().toBuffer())
  out.native(p.nativeId ?? 'test')
  out.finish('a', expected.code)
  return undefined
}, 'codex')
const url = await f.app.listen({ port: 0, host: '127.0.0.1' })
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
try {
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1340, height: 860 } })
  page.setDefaultTimeout(8000)
  const issues: string[] = []
  page.on('pageerror', (e) => issues.push(e.name))
  const id = f.create()
  assert.equal((await f.request(f.enable(id))).statusCode, 200)
  const btn = (name: string) => page.getByRole('button', { name, exact: true })
  await page.goto(url + '/#remote/' + id)
  await page.getByLabel('个人访问密钥').fill(f.token)
  await btn('登录').click()
  const preview = page.getByRole('dialog', { name: '图片预览' })
  const shot = async (name: string) => {
    if (process.env.EGRI_IMAGE_SHOTS)
      await page.screenshot({ path: join(process.env.EGRI_IMAGE_SHOTS, name + '.png') })
  }
  async function checkCenter(number = 1) {
    await preview.waitFor()
    const visibleImage = preview
      .locator('.yarl__slide_current')
      .getByRole('img', { name: '图片 ' + number, exact: true })
    await visibleImage.waitFor()
    await visibleImage.evaluate(async (img) => {
      await (img as HTMLImageElement).decode()
    })
    await preview.evaluate(async (dialog) => {
      await new Promise(requestAnimationFrame)
      await Promise.allSettled(dialog.getAnimations({ subtree: true }).map((a) => a.finished))
    })
    const metrics = await visibleImage.evaluate((img) => {
      const box = img.getBoundingClientRect()
      return {
        dx: box.x + box.width / 2 - innerWidth / 2,
        dy: box.y + box.height / 2 - innerHeight / 2,
        width: box.width,
        height: box.height,
        screen: [innerWidth, innerHeight],
        aspect: (img as HTMLImageElement).naturalWidth / (img as HTMLImageElement).naturalHeight,
      }
    })
    assert.ok(Math.abs(metrics.dx) <= 1 && Math.abs(metrics.dy) <= 1, JSON.stringify(metrics))
    assert.ok(
      metrics.width > 0 && metrics.width <= metrics.screen[0] && metrics.height <= metrics.screen[1],
    )
    assert.ok(Math.abs(metrics.width / metrics.height - metrics.aspect) < 0.02)
    const controls = await preview.getByRole('group', { name: '缩放图片' }).boundingBox()
    assert.ok(
      controls &&
        controls.y >= (metrics.screen[1] + metrics.height) / 2 &&
        controls.y + controls.height <= metrics.screen[1],
    )
    for (const label of ['上一张', '下一张']) {
      const arrow = btn(label)
      if (!(await arrow.isVisible())) continue
      const box = await arrow.boundingBox()
      assert.ok(
        box &&
          (box.x + box.width <= (metrics.screen[0] - metrics.width) / 2 ||
            box.x >= (metrics.screen[0] + metrics.width) / 2 ||
            box.y >= (metrics.screen[1] + metrics.height) / 2),
      )
    }
    return metrics
  }
  const area = page.locator('.composer textarea')
  async function checkAlignment(index: number) {
    const offset = await page
      .locator('.me')
      .nth(index)
      .evaluate(async (row) => {
        await row.querySelector('img')!.decode()
        const thumbnail = row.querySelector('.picture-thumbnail')!.getBoundingClientRect()
        const bubble = row.querySelector('.bubble')!.getBoundingClientRect()
        return bubble.right - thumbnail.right
      })
    assert.ok(Math.abs(offset) <= 1, '用户缩略图应与气泡右对齐，偏移 ' + offset)
  }
  await area.waitFor()
  await page
    .getByLabel('选择消息附件')
    .setInputFiles({ name: 'sample.png', mimeType: 'image/png', buffer: first.buffer })
  await page.locator('.picture-draft img').waitFor()
  await page.locator('.picture-draft .picture-thumbnail').click()
  await checkCenter()
  assert.equal(await btn('下一张').count(), 0)
  await page.keyboard.press('Escape')
  await preview.waitFor({ state: 'hidden' })
  await btn('移除图片 1').click()
  const sample = async (width: number, height: number) => ({
    name: 'sample-' + width + '.png',
    mimeType: 'image/png',
    buffer: await sharp({ create: { width, height, channels: 3, background: '#c9ede7' } })
      .png()
      .toBuffer(),
  })
  await page.getByLabel('选择消息附件').setInputFiles([await sample(600, 1700), await sample(1900, 640)])
  await page.locator('.picture-draft .picture-thumbnail').nth(1).click()
  const wide = await checkCenter(2)
  assert.ok(wide.width > 1000)
  await shot('preview-wide')
  await btn('放大').click()
  await preview.getByText('150%', { exact: true }).waitFor()
  const enlarged = preview.locator('.yarl__slide_current img')
  await preview.evaluate(async (dialog) => {
    await Promise.allSettled(dialog.getAnimations({ subtree: true }).map((a) => a.finished))
  })
  const before = await enlarged.boundingBox()
  assert.ok(before && before.width > wide.width * 1.4)
  await page.mouse.move(670, 430)
  await page.mouse.down()
  await page.mouse.move(790, 430, { steps: 8 })
  await page.mouse.up()
  const after = await enlarged.boundingBox()
  assert.ok(after && after.x > before.x + 50)
  await btn('重置缩放').click()
  await checkCenter(2)
  await preview.getByText('100%', { exact: true }).waitFor()
  await page.keyboard.press('ArrowLeft')
  await checkCenter(1)
  await page.setViewportSize({ width: 390, height: 844 })
  await checkCenter(1)
  await shot('preview-tall')
  await btn('下一张').click()
  await checkCenter(2)
  await page.setViewportSize({ width: 844, height: 390 })
  await checkCenter(2)
  await page.mouse.click(422, 22)
  await preview.waitFor({ state: 'hidden' })
  await page.setViewportSize({ width: 1340, height: 860 })
  await btn('移除图片 2').click()
  await btn('移除图片 1').click()
  const attach = (event: 'paste' | 'drop') =>
    area.evaluate(
      (el, { base64, event }) => {
        const dt = new DataTransfer()
        dt.items.add(
          new File([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], 'image.png', {
            type: 'image/png',
          }),
        )
        const options = { bubbles: true, cancelable: true }
        el.dispatchEvent(
          event === 'paste'
            ? new ClipboardEvent('paste', { ...options, clipboardData: dt })
            : new DragEvent('drop', { ...options, dataTransfer: dt }),
        )
      },
      { base64: first.buffer.toString('base64'), event },
    )
  await attach('drop')
  await attach('paste')
  await btn('移除图片 2').click()
  assert.ok(await btn('发送').isEnabled())
  const sync = page.getByRole('checkbox', { name: '本条图片也同步到本人飞书话题' })
  assert.ok(!(await sync.isChecked()))
  await sync.check()
  await area.fill(prompt)
  await shot('image-draft')
  await btn('发送').click()
  const waitAnswer = async (code: string) =>
    page
      .locator('.assistant .answer')
      .filter({ hasText: code })
      .first()
      .waitFor({ timeout: live ? 70000 : 8000 })
  await waitAnswer(first.code)
  await checkAlignment(0)
  await shot('sent-image')
  await page.locator('.me .picture-thumbnail').first().click()
  await checkCenter()
  await shot('preview-message')
  await btn('关闭预览').click()
  await preview.waitFor({ state: 'hidden' })
  await page.reload()
  await page.locator('.me .picture-thumbnail img').first().waitFor()
  assert.equal(f.roots.length, 1)
  assert.deepEqual(f.sentImages, [f.roots[0].id])
  let downloads = 0
  f.hub.readImages = feishuImages(
    {
      get: async (req) => {
        downloads++
        assert.equal(req?.params.type, 'image')
        assert.equal(req.path.file_key, 'img_test')
        return {
          headers: {},
          getReadableStream: () => Readable.from([second.buffer]),
          writeFile: async () => {
            throw Error()
          },
        }
      },
    },
    new AbortController().signal,
  )
  const root = f.roots[0].id
  const event = fromFeishu(
    {
      sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
      message: {
        message_type: 'post',
        message_id: key(),
        chat_id: 'oc_private',
        chat_type: 'p2p',
        thread_id: 'omt_' + root,
        root_id: root,
        content: JSON.stringify({
          content: [
            [
              { tag: 'img', image_key: 'img_test' },
              { tag: 'text', text: prompt },
            ],
          ],
        }),
      },
    },
    'bot',
  )!
  await f.hub.inbound(event)
  await f.hub.inbound(event)
  await waitAnswer(second.code)
  assert.equal(downloads, 1)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.locator('.me .picture-thumbnail').nth(1).waitFor()
  await checkAlignment(1)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert.equal(await page.locator('.me img[alt="图片 1"]').count(), 2)
  assert.equal(f.main.length, 0)
  assert.equal(f.uploaded.length, 1)
  assert.ok(f.replies.some((r) => r.text.includes(second.code)))
  assert.deepEqual(issues, [])
  await shot('image-mobile')
  await page.locator('.me .picture-thumbnail').nth(1).click()
  await checkCenter()
  await shot('preview-feishu')
  await page.mouse.click(60, 170)
  await preview.waitFor({ state: 'hidden' })
  let received = ''
  f.hub.personal = async (job) => {
    received = job.images?.[0]?.data ?? ''
    return { answer: '已收到测试截图' }
  }
  const bot = f.hub.saveBot(f.admin, {
    id: '',
    name: '看图助手',
    backend: 'personal',
    users: [],
    skills: [],
    enabled: true,
    prompt: '',
    rules: [],
  })
  const chat = f.hub.create(f.admin, { bot: bot.id })
  await page.goto(url + '/#' + chat.id)
  await page.reload()
  await page.getByPlaceholder('给 看图助手 发送消息…').waitFor()
  await attach('paste')
  await page.locator('.picture-draft img').waitFor()
  await page.locator('.composer .submit').click()
  await page.getByText('已收到测试截图', { exact: true }).first().waitFor()
  assert.deepEqual(
    await sharp(Buffer.from(received, 'base64')).raw().toBuffer(),
    await sharp(first.buffer).raw().toBuffer(),
  )
  assert.equal(await page.locator('.me .picture-thumbnail').count(), 1)
  assert.equal(f.uploaded.length, 1)
  assert.deepEqual(issues, [])
  console.log(
    live ? '真实 Codex 读对两张不同图片中的随机数字' : '两次调用均收到正确的图片像素',
    '已核对网页选择、拖入、粘贴、横竖屏居中、多图切换、放大拖动、复位、刷新、模拟飞书话题接续与去重。未访问飞书。',
  )
} finally {
  await browser.close()
  await f.close()
}
