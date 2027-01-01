import { Client, LoggerLevel } from '@larksuiteoapi/node-sdk'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { buffer } from 'node:stream/consumers'
import { feishuMessages } from '../server/feishu-messages.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { setImmediate as tick, setTimeout as sleep } from 'node:timers/promises'
import { readFileSync } from 'node:fs'
import sharp from 'sharp'
import { fromFeishu } from '../server/platforms.ts'
import { feishuImages } from '../server/feishu-images.ts'
import { feishuHistory } from '../server/feishu-history.ts'
import { normalizePicture } from '../server/images.ts'
import { Store, key, secret, profile } from '../server/store.ts'
import { Hub } from '../server/hub.ts'
import { pictureBytes, picturePrompt, type Job, type Source, type Bot } from '../shared.ts'
import { topicFixture } from './topic-fixture.ts'
import { command } from '../server/runner.ts'
const png = readFileSync(new URL('../public/app-192.png', import.meta.url))
const data = png.toString('base64')
const picture = await normalizePicture(png)
const signal = new AbortController().signal
const img = { image_key: 'img_example' }
function event(kind = 'image', content: object = img, group = false, mention = false) {
  return fromFeishu(
    {
      sender: { sender_id: { open_id: 'guest' }, sender_type: 'user' },
      message: {
        message_type: kind,
        message_id: key(),
        chat_id: group ? 'team' : 'private',
        chat_type: group ? 'group' : 'p2p',
        mentions: mention ? [{ key: '@one', id: { open_id: 'self' } }] : [],
        content: JSON.stringify(content),
      },
    },
    'self',
  )!
}
function setup() {
  const store = new Store(':memory:', secret())
  const hub = new Hub(store)
  const owner = profile(store.accounts.get('admin')!)
  hub.saveMember(owner, { ...owner, ids: { feishu: 'owner' } })
  const jobs: Job[] = []
  const answers: string[] = []
  const downloads: string[] = []
  hub.personal = async (job) => {
    jobs.push(job)
    return { answer: '已分析' }
  }
  hub.send = async (_, text) => {
    answers.push(text)
  }
  hub.readImages = async (a) => {
    downloads.push(a.message)
    return a.keys.map(() => picture)
  }
  const bot: Bot = {
    id: '',
    name: '助手',
    backend: 'personal',
    users: [],
    skills: [],
    enabled: true,
    prompt: '',
    rules: [],
    defaultGroupRule: { activity: 'mention', reply: 'thread', groupContext: true, participation: 'low' },
  }
  bot.id = hub.saveBot(owner, bot).id
  hub.platformBots.feishu = bot.id
  return { store, hub, owner, bot, answers, jobs, downloads }
}

test('图片只接受可解码的栅格内容，限制字节和像素，缩放后去除元数据', async () => {
  assert.equal(picture.mime, 'image/png')
  await assert.rejects(normalizePicture(Buffer.from('<svg/>')), /上传/)
  await assert.rejects(normalizePicture(png.subarray(0, 24)), /损坏/)
  await assert.rejects(normalizePicture(Buffer.alloc(pictureBytes + 1)), /10 MB/)
  const jpeg = await sharp({ create: { width: 2800, height: 200, channels: 3, background: 'red' } })
    .jpeg()
    .withMetadata({ orientation: 6 })
    .toBuffer()
  const meta = await sharp((await normalizePicture(jpeg)).bytes).metadata()
  assert.equal(meta.height, 2048)
  assert.ok(!meta.exif)
  for (const buffer of [await sharp(png).webp().toBuffer(), await sharp(png).gif().toBuffer()]) {
    assert.ok((await normalizePicture(buffer)).bytes.length)
  }
})

test('网页权限、会话边界和 30 天过期检查，队列与消息中不存图片正文', async (t) => {
  let release!: () => void
  const barrier = new Promise<void>((resolve) => {
    release = resolve
  })
  const inputs: string[] = []
  const f = await topicFixture(async (_, p, out) => {
    out.native('picture-thread')
    inputs.push(p.images?.[0].data ?? '')
    await barrier
    out.finish('a', 'OK')
    return undefined
  })
  t.after(async () => {
    release()
    await f.close()
  })
  const id = f.create(),
    other = f.create()
  const cookies = { egri_native: f.store.ticket('admin') }
  const url = '/api/images/' + id
  const upload = async (data: string) => f.app.inject({ url, cookies, method: 'POST', payload: { data } })
  assert.equal((await upload('YWJj')).statusCode, 415)
  const res = await upload(data)
  assert.equal(res.statusCode, 200)
  const image = res.json().id
  const path = url + '/' + image
  assert.equal((await f.app.inject({ url: path })).statusCode, 401)
  const member = f.hub.saveMember(f.admin, { id: '', role: 'member', enabled: true, name: '读者', ids: {} })
  assert.equal(
    (await f.app.inject({ url: path, cookies: { egri_native: f.store.ticket(member.id) } })).statusCode,
    403,
  )
  assert.equal((await f.app.inject({ url: '/api/images/' + other + '/' + image, cookies })).statusCode, 404)
  const get = await f.app.inject({ url: path, cookies })
  assert.equal(get.headers['cache-control'], 'no-store')
  assert.deepEqual(get.rawPayload, picture.bytes)
  const send = { op: 'send', id, text: '分析图片', imageIds: [image], delivery: 'queue' }
  assert.equal((await f.request({ ...send, id: other })).statusCode, 400)
  assert.equal((await f.request({ ...send, imageIds: Array(5).fill(image) })).statusCode, 400)
  assert.equal((await f.request(send)).statusCode, 200)
  assert.equal((await f.request(send)).json().queued, 1)
  const detail = f.runtime.detail(id)
  assert.deepEqual(detail.queue?.items[0].imageIds, [image])
  assert.deepEqual(detail.messages[0].imageIds, [image])
  assert.ok(!JSON.stringify(detail).includes(picture.bytes.toString('base64')))
  release()
  await tick()
  assert.deepEqual(inputs, [picture.bytes.toString('base64'), picture.bytes.toString('base64')])
  f.store.db.exec('UPDATE egri_images SET expires=1')
  assert.equal((await f.app.inject({ url: path, cookies })).statusCode, 404)
  f.store.cleanup()
  assert.equal(f.store.db.prepare('select count(*) n from egri_images').get()?.n, 0)
})

test('飞书原图、图文混排和不同语言的富文本，保留 @、正文和图片顺序', () => {
  const pure = event()
  assert.deepEqual(pure.imageKeys, [img.image_key])
  assert.equal(pure.text, picturePrompt)
  const mixed = event(
    'post',
    {
      zh_cn: {
        title: '验收',
        content: [
          [
            { tag: 'at', user_id: 'self' },
            { tag: 'text', text: '请看图' },
          ],
          [
            { tag: 'img', ...img },
            { tag: 'img', image_key: 'img2' },
            { tag: 'img', ...img },
          ],
        ],
      },
    },
    true,
  )
  assert.deepEqual(mixed.imageKeys, [img.image_key, 'img2'])
  assert.equal(mixed.mention, true)
  assert.equal(mixed.text, '验收\n请看图')
  assert.equal(event('file', {}), undefined)
  assert.ok(
    !event('post', {
      content: [
        [
          { tag: 'text', text: '!approve 123' },
          { tag: 'img', ...img },
        ],
      ],
    }).text.startsWith('!'),
  )
})

test('飞书仅通过对应消息的资源流下载，拒绝任意地址、超量、失效连接、超限和无效图片', async () => {
  let count = 0
  const api = {
    get: async (req?: { path: { file_key: string; message_id: string }; params: { type: string } }) => {
      count++
      assert.equal(req?.path.message_id, 'om_msg')
      assert.equal(req.params.type, 'image')
      const bytes = req.path.file_key === 'large' ? Buffer.alloc(pictureBytes + 1) : png
      return {
        getReadableStream: () => Readable.from([bytes.subarray(0, 4), bytes.subarray(4)]),
        headers: {},
        writeFile: async () => {},
      }
    },
  }
  const read = feishuImages(api, signal)
  const input = { message: 'om_msg', keys: ['img_x'] }
  assert.deepEqual((await read(input, signal))[0].bytes, picture.bytes)
  await assert.rejects(read({ ...input, keys: ['https://example.com/'] }, signal))
  await assert.rejects(read({ ...input, keys: ['img', 'img'] }, signal), /重复/)
  await assert.rejects(
    read({ ...input, keys: Array.from({ length: 21 }, (_, i) => 'img_' + i) }, signal),
    /20 张/,
  )
  await assert.rejects(read(input, AbortSignal.abort()))
  assert.equal(count, 1)
  await assert.rejects(read({ ...input, keys: ['large'] }, signal), /10 MB/)
})

test('飞书私聊和群聊同一条富文本默认传 20 张，调整后按新上限拒绝或接收，超限不下载', async () => {
  const { hub, store, jobs, downloads, answers } = setup()
  const multi = (n: number, group = false) => ({
    ...event(
      'post',
      { content: [Array.from({ length: n }, (_, i) => ({ tag: 'img', image_key: 'img_' + i }))] },
      group,
      group,
    ),
    sender: group ? 'guest' : 'owner',
  })
  await hub.dispatch(multi(20))
  await tick()
  await hub.dispatch(multi(20, true))
  await tick()
  assert.deepEqual(
    jobs.map((j) => j.images?.length),
    [20, 20],
  )
  await hub.inbound(multi(21))
  store.images.setLimit(5, 20)
  await hub.inbound(multi(6, true))
  await tick()
  assert.equal(downloads.length, 2)
  assert.ok(answers.some((text) => text.includes('最多添加 5 张')))
  store.images.setLimit(21, 5)
  await hub.dispatch(multi(21))
  await tick()
  assert.deepEqual(
    jobs.map((j) => j.images?.length),
    [20, 20, 21],
  )
})

test('个人助手仅在授权和去重后取图，纯图和图文进入工具禁用的 Claude 消息', async () => {
  const { store, hub, downloads, jobs } = setup()
  const e = { ...event(), sender: 'owner' }
  await hub.dispatch(event())
  await hub.dispatch(e)
  await hub.dispatch(e)
  await tick()
  assert.deepEqual(downloads, [e.id])
  assert.equal(jobs[0].idleOnly, true)
  assert.deepEqual(jobs[0].images, [{ mime: picture.mime, data: picture.bytes.toString('base64') }])
  assert.ok(!jobs[0].prompt.includes('img_example'))
  assert.ok(command(jobs[0], 'personal').includes('--input-format'))
  const history = store.history(jobs[0].session)
  assert.equal(history[0].imageIds?.length, 1)
  assert.equal(store.images.load(jobs[0].session, history[0].imageIds)?.[0].data, jobs[0].images![0].data)
})

test('群内不自动读取路过图片，@ 图文只读，静默和其他群不能借用', async () => {
  const { hub, bot, owner, downloads, jobs } = setup()
  const rich = event(
    'post',
    {
      content: [
        [
          { tag: 'text', text: '@one 帮我看下这张图' },
          { tag: 'img', ...img },
        ],
      ],
    },
    true,
    true,
  )
  hub.saveBot(owner, {
    ...bot,
    rules: [{ chat: 'quiet', activity: 'quiet', reply: 'chat', platform: 'feishu' }],
  })
  await hub.dispatch(event('image', img, true))
  await hub.dispatch({ ...rich, id: key(), chat: 'quiet' })
  await hub.dispatch(rich)
  await tick()
  assert.deepEqual(downloads, [rich.id])
  assert.equal(jobs[0].images?.length, 1)
  assert.ok(command(jobs[0], 'group').includes('--safe-mode'))
  assert.equal(command(jobs[0], 'group')[command(jobs[0], 'group').indexOf('--tools') + 1], '')
})

test('图片追问优先被引消息，同群同范围、本人 5 分钟内的图才能隐式关联，历史不可见时不下载', async () => {
  const { hub, downloads, jobs } = setup()
  const image = (message_id: string, sender = 'guest', ago = 10000, chat_id = 'team') => ({
    message_id,
    msg_type: 'image',
    chat_id,
    create_time: String(Date.now() - ago),
    sender: { id: sender, sender_type: 'user', id_type: 'open_id' },
    body: { content: JSON.stringify(img) },
  })
  const rows = [
    image('across', 'guest', 100, 'elsewhere'),
    image('quoted', 'other'),
    image('recent'),
    image('prior', 'guest', 400000),
  ]
  hub.readGroup = feishuHistory({ list: async () => ({ data: { items: rows } }) }, signal)
  const ask = async (text: string, patch: Partial<Source> = {}) => {
    await hub.dispatch({ ...event('text', { text }, true, true), ...patch })
    await tick()
  }
  await ask('这张截图是什么？')
  await ask('解释一下', { parent: 'quoted' })
  await ask('你好')
  rows.splice(2, 1)
  await ask('帮忙看截图')
  assert.deepEqual(downloads, ['recent', 'quoted'])
  assert.equal(jobs[0].images?.length, 1)
  assert.doesNotMatch(jobs[0].prompt, /img_example|attachment|recent/)
  assert.ok(jobs.slice(2).every((j) => !j.images))
})

test('群内图片加载过程中撤权后停止，未能下载时不发送缺图请求', async () => {
  const { hub, bot, owner, jobs, answers } = setup()
  hub.readImages = async () => {
    throw Error('sensitive details')
  }
  await hub.dispatch(event('image', img, true, true))
  await tick()
  assert.match(answers[0], /无法读取图片/)
  assert.doesNotMatch(answers[0], /sensitive/)
  let finish!: () => void
  hub.readImages = async () => {
    await new Promise<void>((r) => {
      finish = r
    })
    return [picture]
  }
  await hub.dispatch(event('image', img, true, true))
  await sleep(1)
  hub.saveBot(owner, { ...bot, defaultGroupRule: undefined })
  finish()
  await tick()
  assert.equal(jobs.length, 0)
  assert.equal(answers.length, 1)
})

test('工作台图片只在本条勾选后上传，上传中解绑后不投递', async (t) => {
  const f = await topicFixture()
  t.after(() => f.close())
  const id = f.create()
  await f.request(f.enable(id))
  const image = f.store.images.put(id, picture)
  const sync = f.runtime.detail(id).session.feishuAccess!.revision
  const msg = { op: 'send', id, text: '看图', imageIds: [image] }
  assert.equal((await f.request(msg)).statusCode, 200)
  await tick()
  assert.deepEqual(f.uploaded, [])
  assert.equal((await f.request({ ...msg, imageTopic: crypto.randomUUID() })).statusCode, 409)
  let release!: () => void
  f.flags.waitImage = new Promise<void>((r) => {
    release = r
  })
  assert.equal((await f.request({ ...msg, imageTopic: sync })).statusCode, 200)
  await tick()
  assert.equal(f.uploaded.length, 1)
  assert.equal((await f.request({ op: 'unlink', id, platform: 'feishu' })).statusCode, 200)
  release()
  await tick()
  assert.deepEqual(f.sentImages, [])
  assert.deepEqual(f.main, [])
})

test('个人助手只在同一入口明确追问上一轮图片时带图，不把旧图带给其他问题', async () => {
  const { store, hub, jobs, bot, owner } = setup()
  const { id } = hub.create(owner, { bot: bot.id })
  const image = store.images.put(id, picture)
  const ask = async (question: string, ids?: string[]) => {
    hub.post(hub.get(owner, id), question, 'web', undefined, undefined, ids)
    await tick()
    return jobs.at(-1)!.images
  }
  const first = await ask('看图', [image])
  assert.equal(first?.length, 1)
  assert.deepEqual(await ask('刚才那张图右下角是什么'), first)
  assert.equal(await ask('明天是几号'), undefined)
  await ask('看图', [image])
  store.add(id, { body: '另一端的图片', role: 'user', source: 'feishu', imageIds: [image] })
  assert.equal(await ask('上张图是什么'), undefined)
})

test('飞书 SDK 通过本地 HTTP 服务验证下载、带文件名的图片上传、话题回复', async (t) => {
  const posted: Buffer[] = []
  const paths: string[] = []
  const server = createServer(async (req, res) => {
    paths.push(req.url!)
    if (req.method === 'GET') {
      res.setHeader('Content-Type', 'image/png')
      res.end(png)
      return
    }
    posted.push(await buffer(req))
    res.setHeader('Content-Type', 'application/json')
    const result =
      posted.length === 1
        ? { image_key: 'img_test' }
        : { message_id: 'om_reply', chat_id: 'chat', root_id: 'om_root' }
    res.end(JSON.stringify({ code: 0, data: result }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const domain = 'http://127.0.0.1:' + addr.port
  const { im } = new Client({
    domain,
    appId: 'fixture',
    appSecret: 'fixture',
    disableTokenCache: true,
    loggerLevel: LoggerLevel.error,
  })
  const [normalized] = await feishuImages(im.messageResource, signal)(
    { message: 'om_source', keys: ['img_test'] },
    signal,
  )
  assert.deepEqual(normalized, picture)
  const batch = Array.from({ length: 20 }, (_, i) => 'batch_' + i)
  const downloaded = await feishuImages(im.messageResource, signal)(
    { message: 'om_source', keys: batch },
    signal,
  )
  assert.equal(downloaded.length, 20)
  assert.ok(downloaded.every((p) => p.bytes.equals(picture.bytes)))
  assert.deepEqual(
    paths.splice(1).sort(),
    batch.map((id) => '/open-apis/im/v1/messages/om_source/resources/' + id + '?type=image').sort(),
  )
  const port = feishuMessages(im.message, signal, undefined, im.image).topic!
  await port.reply({ chat: 'chat', root: 'om_root' }, '', undefined, undefined, {
    bytes: normalized.bytes,
    check() {},
  })
  assert.deepEqual(paths, [
    '/open-apis/im/v1/messages/om_source/resources/img_test?type=image',
    '/open-apis/im/v1/images',
    '/open-apis/im/v1/messages/om_root/reply',
  ])
  assert.ok(posted[0].includes('name="image"; filename="egri.png"'))
  assert.ok(posted[0].includes('Content-Type: image/png'))
  assert.ok(posted[0].includes(normalized.bytes))
  const reply = JSON.parse(posted[1].toString())
  assert.equal(reply.msg_type, 'image')
  assert.equal(reply.reply_in_thread, true)
  assert.equal(JSON.parse(reply.content).image_key, 'img_test')
})
