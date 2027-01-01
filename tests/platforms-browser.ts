// Isolated Egri server, real browser and opt-in Claude Code. The transport never contacts an office platform.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { setTimeout as sleep } from 'node:timers/promises'
import { secret, Store, key } from '../server/store.ts'
import { appFor } from '../server/app.ts'
import { Hub } from '../server/hub.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { personalAssistant } from '../server/assistant.ts'
import { feishuHistory } from '../server/feishu-history.ts'
import { feishuMessages } from '../server/feishu-messages.ts'
import { fromFeishu, type Connector } from '../server/platforms.ts'
import type { Channel, Platform } from '../shared.ts'

const directory = realpathSync(mkdtempSync(join(tmpdir(), 'egri-platform-ui-')))
const token = secret()
const store = new Store(join(directory, 'egri.sqlite'), token)
const hub = new Hub(store)
const live = process.argv.includes('--live-agent')
const expectOffline = process.argv.includes('--expect-connection-failure')
if (expectOffline) assert.ok(live)
if (live) hub.personal = personalAssistant
const runtime = new Runtime(store, {
  roots: [directory],
  files: { claude: 'test' },
  run: async () => {
    throw Error('unexpected execution')
  },
})
const connections = new Map<Platform, Parameters<Connector>[2]>()
const sent: string[] = []
const targets: Channel[] = []
const cards: string[] = []
const reactions: string[] = []
const open: Connector = async (p, credentials, receive, status, signal) => {
  if (credentials.identity === 'invalid-app') throw new Error('invalid application')
  connections.set(p, receive)
  signal.addEventListener('abort', () => {
    if (connections.get(p) === receive) connections.delete(p)
  })
  status('online')
  if (p === 'feishu') {
    const deliver = feishuMessages(
      {
        async create(req) {
          const { receive_id, msg_type, content } = req!.data
          targets.push({ platform: p, chat: receive_id })
          if (msg_type === 'interactive') cards.push(content)
          else if (msg_type === 'post') {
            const cell = JSON.parse(content).zh_cn.content[0][0]
            assert.equal(cell.tag, 'md')
            sent.push(cell.text)
          } else sent.push(JSON.parse(content).text)
          return { data: { message_id: 'card' } }
        },
        async patch(req) {
          assert.equal(req!.path.message_id, 'card')
          const { content } = req!.data
          cards.push(content)
          const card = JSON.parse(content)
          if (card.header.template !== 'blue') {
            const block = card.body.elements[0]
            sent.push(block.tag === 'markdown' ? block.content : block.text.content)
          }
          return { code: 0 }
        },
        async reply() {
          throw Error('unexpected thread')
        },
      },
      signal,
      {
        async create(req) {
          reactions.push(req!.data.reaction_type.emoji_type + ' ' + req!.path.message_id)
          return { data: { reaction_id: 'processing-id' } }
        },
        async delete(req) {
          reactions.push('remove ' + req!.path.reaction_id + ' ' + req!.path.message_id)
          return { code: 0 }
        },
      },
    )
    deliver.readGroup = feishuHistory(
      {
        async list(req) {
          assert.equal(req?.params.container_id, 'team')
          return {
            data: {
              items: [
                ...Array.from({ length: 34 }, (_, i) => ({
                  message_id: 'unrelated-' + i,
                  root_id: 'discussion',
                  chat_id: 'team',
                  msg_type: 'text',
                  create_time: String(Date.now() - 500 - i * 50),
                  sender: { id: 'other', sender_type: 'user', id_type: 'open_id' },
                  body: { content: JSON.stringify({ text: '另一项目的排期讨论 ' + i }) },
                })),
                {
                  message_id: 'one',
                  root_id: 'discussion',
                  chat_id: 'team',
                  msg_type: 'text',
                  create_time: String(Date.now() - 3000),
                  sender: { id: 'person', sender_type: 'user', id_type: 'open_id' },
                  body: { content: JSON.stringify({ text: '青松项目的发布检查编号是 64821。' }) },
                },
              ],
            },
          }
        },
      },
      signal,
    )
    return deliver
  }
  return async (link, text) => {
    targets.push(link)
    sent.push(text)
  }
}
const app = appFor(hub, { secure: false, runtime, connections: { directory, open } })
const url = await app.listen({ host: '127.0.0.1', port: 0 })
const browser = await chromium.launch({
  channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
})
try {
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1360, height: 860 } })
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.name))
  page.on('request', (req) => {
    if (!req.url().startsWith(url) && /^https?:/.test(req.url())) errors.push('external')
  })
  page.setDefaultTimeout(5500)
  const btn = (name: string) => page.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog')
  const close = async () => dialog.waitFor({ state: 'detached' })
  const shot = async (name: string) => {
    if (process.env.EGRI_PLATFORM_SHOTS)
      await page.screenshot({
        path: join(process.env.EGRI_PLATFORM_SHOTS, name + '.png'),
        animations: 'disabled',
      })
  }
  const field = (name: string) => page.getByLabel(name, { exact: true })
  await page.goto(url)
  await field('个人访问密钥').fill(token)
  await btn('登录').click()
  await btn('平台接入').click()
  await btn('接入飞书').click()
  const marker = '核算-' + key()
  if (live) {
    assert.equal(await field('消息处理 Agent').inputValue(), 'direct/personal')
    await field('处理指令（可选）').fill(
      '回答计算问题时只回复 ' + marker + ' 和最终的阿拉伯数字，以一个空格分隔。不要使用工具。',
    )
    await shot('feishu-direct')
  } else {
    await dialog.getByRole('button', { name: '新建智能体' }).click()
    await field('智能体名称').fill('研发答疑助手')
    await btn('权限').click()
    await dialog.getByText('仅管理员和勾选的成员', { exact: false }).waitFor()
    assert.ok(await dialog.getByRole('checkbox').first().isChecked())
    await btn('群规则').click()
    assert.equal(await field('飞书群 ID').count(), 0)
    await dialog.getByRole('combobox', { name: '默认活跃程度', exact: true }).selectOption('keyword')
    await field('默认触发关键词').fill('测试默认关键词')
    await dialog.getByRole('combobox', { name: '默认回复模式', exact: true }).selectOption('thread')
    await btn('技能').click()
    await dialog
      .getByText(/团队资料/)
      .first()
      .waitFor()
    await btn('保存智能体').click()
    await field('消息处理 Agent').waitFor()
    assert.ok(await field('消息处理 Agent').inputValue())
    await shot('platform-form')
  }
  await field('App ID').fill('sample-app')
  await field('App Secret').fill(secret())
  await btn('仅保存').click()
  await close()
  const id = hub.platformBots.feishu
  assert.ok(id)
  assert.equal(store.bots.all().length, 1)
  const checklist =
    '请核对项目的**发布清单**。\n\n```sh\ncheck\n```\n\n| 检查 | 结果 |\n| --- | --- |\n| 构建 | 完成 |'
  if (!live) {
    await btn('智能体').click()
    await page
      .locator('.row')
      .filter({ hasText: '研发答疑助手' })
      .getByRole('button', { name: '团队资料' })
      .click()
    const policy = dialog.getByRole('switch', { name: '发布和回滚需独立审核' })
    if (await policy.isChecked()) await policy.click()
    await dialog.getByText(/系统管理员可直接发布/).waitFor()
    await btn('技能').click()
    await btn('新建技能').click()
    await field('技能名称').fill('部署')
    await field('技能说明').fill(checklist)
    await btn('直接发布').click()
    await dialog.locator('summary').filter({ hasText: '部署' }).click()
    await dialog.getByText(/v1 · 已发布 · 当前生效/).waitFor()
    await btn('关闭').click()
    await close()
  }
  await page.reload()
  await btn('平台接入').click()
  // A tab can outlive a deployment. Simulate the previous build's on-demand
  // assets being removed after the workbench itself has loaded.
  const assets = '**/assets/*'
  const missing: string[] = []
  if (!live)
    await page.route(assets, async (route) => {
      missing.push(new URL(route.request().url()).pathname)
      await route.fulfill({ status: 404, body: '' })
    })
  await btn('管理飞书').click()
  await field('App Secret').waitFor()
  await dialog.getByText('如何获取凭据并配置权限？').click()
  await dialog.getByText('im:message.reactions:write_only').waitFor()
  await dialog.getByText('如何获取凭据并配置权限？').click()
  assert.deepEqual(missing, [])
  if (!live) {
    await btn('更换飞书应用').click()
    await field('新 App ID').waitFor()
    await btn('取消').click()
    await btn('关闭').click()
    await close()
    await btn('绑定我的飞书账号').click()
    await field('飞书账号 ID').waitFor()
    await btn('关闭').click()
    await close()
    assert.deepEqual(missing, [])
    // A different lazy dialog can still fail. Recovery must leave navigation usable.
    await btn('智能体').click()
    await btn('新建智能体').click()
    await page.getByRole('status').filter({ hasText: '窗口资源加载失败' }).waitFor()
    assert.ok(missing.length > 0)
    assert.equal(await page.locator('dialog[open]').count(), 0)
    await page.unroute(assets)
    await btn('平台接入').click()
    await btn('管理飞书').click()
  }
  assert.equal(await field('App Secret').inputValue(), '')
  assert.equal(await field('App ID').inputValue(), '')
  assert.equal(await field('消息处理 Agent').inputValue(), id)
  await btn('保存并连接').click()
  await btn('确认连接').waitFor()
  assert.equal(connections.size, 0)
  await btn('确认连接').click()
  await close()
  await page.locator('.platform-row').filter({ hasText: '飞书' }).getByText('已连接').waitFor()
  await btn('绑定我的飞书账号').click()
  await field('飞书账号 ID').waitFor()
  await shot('feishu-bind')
  assert.match(
    String(
      await hub.dispatch({
        platform: 'feishu',
        id: key(),
        text: '!id',
        sender: 'owner',
        chat: 'direct',
        group: false,
        mention: false,
      }),
    ),
    /账号 ID：owner/,
  )
  await field('飞书账号 ID').fill('owner')
  await btn('确认绑定本人账号').click()
  await close()
  await page.getByText('我的账号已绑定').waitFor()
  assert.equal(connections.size, 1)
  const question = expectOffline
    ? '你好'
    : live
      ? '请计算 31 × 17 并用指定格式回复，禁止使用工具。'
      : '怎么部署'
  const event = fromFeishu(
    {
      sender: { sender_type: 'user', sender_id: { open_id: 'owner' } },
      message: {
        chat_type: 'p2p',
        message_type: 'text',
        chat_id: 'direct',
        message_id: key(),
        content: JSON.stringify({ text: question }),
      },
    },
    'app-self',
  )!
  connections.get('feishu')!(event)
  connections.get('feishu')!(event)
  const openRecord = async () => {
    await btn('会话').first().click()
    assert.equal(await page.locator('.inbox-row').count(), 0)
    await btn('平台接入').click()
    await btn('消息记录').click()
    await page
      .locator('.record-item')
      .filter({ hasText: live && !expectOffline ? '计算' : question })
      .first()
      .click()
  }
  if (expectOffline) {
    await openRecord()
    await page.locator('.pending').filter({ hasText: '正在重试连接模型服务' }).waitFor()
    await page
      .locator('.pending')
      .filter({ hasText: /已用 [1-9]\d* 秒/ })
      .waitFor()
  }
  for (let i = 0; i < (live ? 2100 : 50) && !sent.length; i++) {
    if (!expectOffline && store.sessions.all().some((s) => s.status === 'failed'))
      throw Error('智能体执行失败')
    await sleep(60)
  }
  if (live && !expectOffline && store.sessions.all().some((s) => s.status === 'failed')) {
    throw Error(
      sent[0]?.includes('超时') ? '本机 Claude Code 私聊超过 120 秒' : '本机 Claude Code 私聊失败',
    )
  }
  assert.equal(sent.length, 1)
  assert.equal(targets.length, 1)
  assert.equal(targets[0].platform, 'feishu')
  assert.equal(targets[0].chat, 'direct')
  if (live) {
    assert.deepEqual(reactions, [
      'GoGoGo ' + event.id,
      'remove processing-id ' + event.id,
      ...(expectOffline ? [] : ['DONE ' + event.id]),
    ])
    console.log('模拟飞书已核对原消息上的处理表情、删除 ID 与最终状态。')
  }
  if (expectOffline) {
    assert.match(cards.at(-1)!, /连接失败/)
    assert.match(sent[0], /无法连接模型服务/)
  } else if (live) {
    assert.ok(sent[0].includes(marker) && sent[0].includes('527'), '应执行接入页的处理指令并回答私聊问题')
    if (cards.length) {
      assert.match(cards[0], /正在处理|正在重试/)
      assert.match(cards.at(-1)!, /已完成/)
      const block = JSON.parse(cards.at(-1)!).body.elements[0]
      assert.equal(block.content ?? block.text.content, sent[0])
      console.log('模拟飞书只创建了一张卡片，终稿在原卡片更新。')
    }
  } else assert.ok(sent[0].startsWith(checklist))
  const sessions = store.sessions.all()
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].inbox, 'feishu')
  const messages = store.history(sessions[0].id)
  if (expectOffline) {
    assert.equal(messages.length, 2)
    assert.equal(messages[1].delivery?.state, 'notified')
    await page.locator('.turnerror').filter({ hasText: 'Claude Code 多次无法连接模型服务' }).waitFor()
  } else {
    assert.deepEqual(
      messages.map((m) => m.body),
      [question, sent[0]],
    )
    await openRecord()
  }
  await page.locator('.platform-inbox').waitFor()
  await page
    .getByText(expectOffline ? /已发送状态提示至\s*飞书/ : /已提交至\s*飞书/)
    .first()
    .waitFor()
  assert.equal(await page.locator('.composer textarea').count(), 0)
  if (!live) {
    await page.locator('.turns .md strong').filter({ hasText: '发布清单' }).waitFor()
    await page.locator('.turns .md pre code').filter({ hasText: 'check' }).waitFor()
    await page.locator('.turns .md table').filter({ hasText: '构建' }).waitFor()
  }
  if (live) {
    await shot('feishu-inbox')
    await page.setViewportSize({ width: 390, height: 844 })
    await page.locator('.platform-inbox').waitFor()
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await shot('feishu-mobile')
    if (!expectOffline) {
      await page.setViewportSize({ width: 1360, height: 860 })
      await btn('平台接入').click()
      await btn('群问答设置').click()
      assert.ok(await dialog.getByRole('switch', { name: '默认响应群内 @' }).isChecked())
      await field('读取近期讨论，支持群聊总结').check()
      await dialog.locator('.default-group summary').filter({ hasText: '主动参与频率设置' }).click()
      await dialog.getByRole('combobox', { name: '默认回复模式' }).selectOption('chat')
      await field('默认群聊记忆').check()
      await dialog.getByRole('combobox', { name: '默认主动参与程度', exact: true }).selectOption('low')
      assert.equal(await field('飞书群 ID').count(), 0)
      await shot('feishu-group-settings')
      await btn('保存智能体').click()
      await close()
      await page.locator('.platform-row').filter({ hasText: '默认响应 @' }).waitFor()
      const ask = (text: string, sender = 'guest') =>
        connections.get('feishu')!(
          fromFeishu(
            {
              sender: { sender_type: 'user', sender_id: { open_id: sender } },
              message: {
                chat_id: 'team',
                chat_type: 'group',
                root_id: 'discussion',
                parent_id: 'one',
                message_id: key(),
                message_type: 'text',
                mentions: [{ key: '@bot', id: { open_id: 'app-self' } }],
                content: JSON.stringify({ text: '@bot ' + text }),
              },
            },
            'app-self',
          )!,
        )
      ask('请只总结我引用的那条消息，写出项目名和原始编号数字。')
      for (let i = 0; i < 2100 && sent.length < 2; i++) {
        if (store.sessions.all().some((s) => s.status === 'failed')) throw Error('群问答失败')
        await sleep(60)
      }
      assert.equal(sent.length, 2)
      assert.equal(targets[1].chat, 'team')
      assert.ok(
        sent[1].includes('64821') && sent[1].includes('青松') && !sent[1].includes(marker),
        '群总结应包含本群的验收编号和项目名',
      )
      const botId = hub.platformBots.feishu!
      assert.ok(
        store.notebook.list(botId).some((note) => JSON.stringify(note).includes('青松')),
        '真实 Claude Code 应提取被引用项目的摘要',
      )
      await btn('群聊记忆').click()
      await page.locator('.group-review').filter({ hasText: '青松' }).first().waitFor()
      await shot('feishu-memory')
      const session = runtime.request({ op: 'spawn', agent: 'claude', id: 'local', directory }) as {
        id: string
      }
      ask('!write 更新发布清单', 'owner')
      await page.getByRole('button', { name: /群写入申请/ }).click()
      assert.equal(store.sessions.all().length, 2)
      assert.equal(hub.view(store.accounts.get('admin')!).sessions.length, 0)
      await btn('审核申请').click()
      const reviewText = dialog.getByRole('textbox', { name: '申请内容' })
      assert.equal(await reviewText.inputValue(), '更新发布清单')
      await reviewText.fill('仅核对清单')
      await dialog.getByLabel('目标开发会话').selectOption(session.id)
      await shot('feishu-review')
      await btn('批准并转为草稿').click()
      await close()
      assert.equal(await page.locator('.composer textarea').inputValue(), '仅核对清单')
      assert.equal(runtime.detail(session.id).messages.length, 0)
      assert.equal(store.groupRequests.all().length, 0)
      assert.equal(sent.length, 3)
      assert.ok(sent[2].includes('尚未执行'))
      console.log(
        '真实 Claude Code 已总结本地模拟的飞书群讨论。未绑定成员提交申请，所有者在浏览器审核后仅生成草稿。',
      )
    }
    console.log(
      expectOffline
        ? '真实 Claude Code 连接失败，浏览器重试进度和飞书失败提示已验证。飞书收发使用本地替身。'
        : '浏览器已验证飞书应用直接选用真实 Claude Code、处理指令、私聊事件去重、原会话回送和来信记录。飞书收发使用本地替身。',
    )
  } else {
    await btn('平台接入').click()
    const session = runtime.request({ op: 'spawn', agent: 'claude', id: 'local', directory }) as {
      id: string
    }
    const privateMessage = (text: string) =>
      hub.dispatch({
        id: key(),
        text,
        platform: 'feishu',
        sender: 'owner',
        group: false,
        chat: 'direct',
        mention: false,
      })
    assert.match(String(await privateMessage('!use ' + session.id)), /同步会话/)
    assert.deepEqual(runtime.detail(session.id).session.links, [])
    const enable = async () => {
      const { connections } = await (await page.request.get(url + '/api/state')).json()
      await runtime.request({
        op: 'syncTopic',
        id: session.id,
        platform: 'feishu',
        sender: 'owner',
        revision: connections.feishu.revision,
      })
      assert.deepEqual(runtime.detail(session.id).session.links, ['feishu'])
    }
    await enable()
    await runtime.request({ op: 'unlink', id: session.id, platform: 'feishu' })
    await privateMessage('部署')
    for (let i = 0; i < 30 && sent.length < 2; i++) await sleep(60)
    assert.equal(sent.length, 2)
    assert.equal(sent[1], sent[0])
    assert.deepEqual(runtime.detail(session.id).session.links, [])
    const previous = connections.get('feishu')
    await btn('管理飞书').click()
    await page.locator('.toast').waitFor({ state: 'detached' })
    await shot('feishu-manage')
    await btn('更换飞书应用').click()
    await dialog.getByRole('alert').filter({ hasText: '1 人' }).waitFor()
    await shot('feishu-switch')
    await page.setViewportSize({ width: 390, height: 844 })
    await btn('确认更换并连接').scrollIntoViewIfNeeded()
    assert.ok(await dialog.locator('.body').evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
    await btn('取消').click()
    await page.setViewportSize({ width: 1360, height: 860 })
    assert.equal(connections.get('feishu'), previous)
    await field('App ID').fill('invalid-app')
    await field('App Secret').fill(secret())
    await btn('更换飞书应用').click()
    assert.equal(await field('新 App ID').inputValue(), 'invalid-app')
    await btn('确认更换并连接').click()
    await page
      .getByText(/原接入已保留/)
      .first()
      .waitFor()
    assert.equal(connections.get('feishu'), previous)
    assert.equal(store.accounts.get('admin')?.ids.feishu, 'owner')
    await enable()
    await field('新 App ID').fill('replacement-app')
    await field('新 App Secret').fill(secret())
    await btn('确认更换并连接').click()
    await close()
    assert.ok(connections.has('feishu') && connections.get('feishu') !== previous)
    assert.deepEqual(runtime.detail(session.id).session.links, [])
    assert.equal(store.accounts.get('admin')?.ids.feishu, undefined)
    await page.reload()
    await btn('平台接入').click()
    await btn('绑定我的飞书账号').waitFor()
    await btn('管理飞书').click()
    assert.equal(await field('消息处理 Agent').inputValue(), id)
    assert.equal(await field('App ID').inputValue(), '')
    assert.equal(await field('App Secret').inputValue(), '')
    await btn('断开连接').click()
    await close()
    assert.equal(connections.size, 0)
    await btn('智能体').click()
    await page.locator('.bot-platforms').filter({ hasText: '飞书' }).click()
    await dialog.waitFor()
    assert.equal(await field('消息处理 Agent').inputValue(), id)
    assert.equal(await field('App Secret').getAttribute('type'), 'password')
    await btn('仅保存').click()
    await close()
    await btn('平台接入').click()
    await btn('管理飞书').waitFor()
    assert.equal(await page.locator('.platform-row').count(), 1)
    await btn('消息记录').click()
    assert.equal(await page.getByLabel('筛选消息平台').count(), 0)
    await page.locator('.toast').waitFor({ state: 'detached' })
    await shot('platforms')
    await page.setViewportSize({ width: 390, height: 844 })
    await btn('管理飞书').click()
    await dialog.waitFor()
    assert.ok(
      await dialog.evaluate((el) =>
        [el, ...el.querySelectorAll('.body')].every((n) => n.scrollWidth <= n.clientWidth + 1),
      ),
    )
    await shot('platform-mobile')
    await btn('移除接入').click()
    await btn('确认移除').click()
    await close()
    await btn('接入飞书').waitFor()
    assert.equal(await page.locator('.platform-row').filter({ hasText: '研发答疑助手' }).count(), 0)
    assert.equal(connections.size, 0)
    // Exercise personal permissions without a real account, Claude subprocess, or network transport.
    hub.personal = async () => {
      throw Error('unexpected personal execution')
    }
    hub.changed()
    await page.setViewportSize({ width: 1360, height: 860 })
    await page.reload()
    await btn('平台接入').click()
    await btn('接入飞书').click()
    await field('消息处理 Agent').selectOption('direct/personal')
    await field('App ID').fill('personal-app')
    await field('App Secret').fill(secret())
    await btn('保存并连接').click()
    await btn('确认连接').click()
    await close()
    await btn('绑定我的飞书账号').click()
    await field('飞书账号 ID').fill('owner')
    await btn('确认绑定本人账号').click()
    await close()
    await page.getByText('我的账号已绑定').waitFor()
    const personalId = hub.platformBots.feishu!
    const openPermissions = async () => {
      if (page.viewportSize()!.width < 800) await btn('导航').click()
      await btn('智能体').click()
      await page
        .locator('.bot-row')
        .filter({ hasText: '飞书消息处理' })
        .getByRole('button', { name: '配置', exact: true })
        .click()
      await dialog.getByRole('button', { name: '能力与权限', exact: true }).click()
      await dialog.getByText('仅限本人', { exact: true }).waitFor()
      await dialog.getByText(/按需读取技能说明/).waitFor()
      await dialog.getByText('查看固定限制与隐私保护').click()
      await dialog.getByText(/MCP 仅开放本轮已授权的工具/).waitFor()
      await dialog.getByText('查看固定限制与隐私保护').click()
      await dialog.getByText('仅管理员可申请', { exact: true }).waitFor()
      assert.equal(await dialog.getByRole('checkbox').count(), 0)
    }
    await openPermissions()
    const networkPanel = dialog.locator('.assistant-network')
    const readPages = networkPanel.getByRole('switch', { name: '网页阅读' })
    await readPages.click()
    await networkPanel.getByRole('button', { name: '群聊提问' }).click()
    assert.equal(await readPages.isChecked(), false)
    await networkPanel.getByRole('switch', { name: '网页搜索' }).click()
    await networkPanel.getByRole('button', { name: '定时执行' }).click()
    assert.equal(await readPages.isChecked(), false)
    assert.equal(await networkPanel.getByRole('switch', { name: '网页搜索' }).isChecked(), false)
    await networkPanel.getByRole('button', { name: '本人私聊' }).click()
    assert.equal(await readPages.isChecked(), true)
    await dialog.getByText('默认开启').waitFor()
    const defaults = dialog.getByRole('switch', { name: '默认响应群内 @' })
    assert.ok(await defaults.isChecked())
    await shot('personal-permissions')
    await networkPanel.scrollIntoViewIfNeeded()
    await shot('assistant-network')
    await btn('设置群规则').click()
    assert.equal(await field('飞书群 ID').count(), 0)
    assert.ok(await field('读取近期讨论，支持群聊总结').isChecked())
    assert.equal(await field('默认总结回看天数').inputValue(), '1')
    assert.equal(await field('默认总结消息条数').inputValue(), '30')
    assert.ok(await field('默认群聊记忆').isChecked())
    assert.equal(
      await dialog.getByRole('combobox', { name: '默认主动参与程度', exact: true }).inputValue(),
      'low',
    )
    assert.equal(store.bots.get(personalId)?.defaultGroupRule?.reply, 'auto')
    assert.equal(
      await dialog.getByRole('combobox', { name: '默认回复模式', exact: true }).inputValue(),
      'auto',
    )
    await dialog.getByText(/智能体在回答时选择回复方式/).waitFor()
    await shot('default-group')
    await btn('保存智能体').click()
    await close()
    assert.deepEqual(store.bots.get(personalId)?.rules, [])
    assert.equal(store.bots.get(personalId)?.defaultGroupRule?.activity, 'mention')
    const savedNetwork = store.bots.get(personalId)?.assistantNetwork
    assert.equal(savedNetwork?.owner.fetch, true)
    assert.equal(savedNetwork?.group.search, true)
    assert.equal(savedNetwork?.scheduled.search, false)
    await page.reload()
    await btn('平台接入').click()
    await page.locator('.platform-row').filter({ hasText: '默认响应 @' }).waitFor()
    hub.personal = async () => ({
      answer: '收到',
      assistantCalls: {
        egri_topics: {
          topics: [
            { title: '青松验收', summary: '接口已完成', decisions: ['按期发布'], tasks: ['验证回滚'] },
          ],
        },
      },
    })
    await hub.dispatch({
      platform: 'feishu',
      group: true,
      mention: true,
      id: key(),
      chat: 'team',
      text: '青松验收，接口已完成，按期发布，待办是验证回滚。',
      sender: 'someone',
    })
    await btn('群聊记忆').click()
    await page.getByText('青松验收').waitFor()
    await page.getByText('待办 · 验证回滚').waitFor()
    await shot('topic-memory')
    await btn('编辑摘要').click()
    await page.getByRole('textbox', { name: '摘要', exact: true }).fill('接口已验收')
    await page.getByRole('textbox', { name: '待办', exact: true }).fill('补充文档')
    await btn('保存摘要').click()
    await page.getByText('待办 · 补充文档').waitFor()
    assert.equal(store.notebook.list(personalId)[0].summary, '接口已验收')
    await btn('删除记忆').click()
    await btn('确认删除').click()
    await page.getByText('暂无群聊记忆').waitFor()
    assert.equal(store.notebook.list(personalId).length, 0)
    await btn('群问答设置').click()
    assert.ok(await defaults.isChecked())
    assert.ok(await field('默认群聊记忆').isChecked())
    assert.equal(
      await dialog.getByRole('combobox', { name: '默认主动参与程度', exact: true }).inputValue(),
      'low',
    )
    await field('读取近期讨论，支持群聊总结').check()
    await dialog.locator('.default-group summary').filter({ hasText: '主动参与频率设置' }).click()
    await dialog.getByRole('combobox', { name: '默认回复模式', exact: true }).selectOption('chat')
    await field('默认额外限制主动分析间隔（秒）').fill('9')
    await field('默认总结回看天数').fill('7')
    await field('默认总结消息条数').fill('45')
    await btn('添加例外').click()
    assert.equal(
      await dialog.getByRole('combobox', { name: '活跃程度', exact: true }).inputValue(),
      'quiet',
    )
    await dialog.getByRole('combobox', { name: '活跃程度', exact: true }).selectOption('mention')
    await field('飞书群 ID').fill('oc_group')
    await dialog.getByRole('combobox', { name: '回复模式', exact: true }).selectOption('auto')
    assert.equal(await field('总结回看天数').inputValue(), '7')
    await field('总结回看天数').fill('30')
    await field('总结消息条数').fill('100')
    await field('读取本群近期讨论').uncheck()
    await dialog.getByRole('combobox', { name: '主动参与程度', exact: true }).selectOption('high')
    await dialog.getByRole('checkbox', { name: '群聊记忆', exact: true }).uncheck()
    await btn('保存智能体').click()
    await close()
    assert.deepEqual(store.bots.get(personalId)?.users, [])
    assert.equal(store.bots.get(personalId)?.rules[0].groupContext, false)
    assert.equal(store.bots.get(personalId)?.rules[0].reply, 'auto')
    assert.equal(store.bots.get(personalId)?.rules[0].summaryDays, 30)
    assert.equal(store.bots.get(personalId)?.rules[0].summaryLimit, 100)
    assert.equal(store.bots.get(personalId)?.rules[0].memory, false)
    assert.equal(store.bots.get(personalId)?.rules[0].participation, 'high')
    await page.reload()
    await page.setViewportSize({ width: 390, height: 844 })
    await openPermissions()
    assert.ok(await defaults.isChecked())
    assert.deepEqual(store.bots.get(personalId)?.defaultGroupRule, {
      activity: 'mention',
      groupContext: true,
      reply: 'chat',
      cooldown: 9,
      summaryDays: 7,
      summaryLimit: 45,
      memory: true,
      participation: 'low',
    })
    await dialog.getByText('默认开启').waitFor()
    await dialog.getByText(/只看当前问题/).waitFor()
    const group = dialog.getByRole('switch', { name: '群问答 oc_group' })
    assert.ok(await group.isChecked())
    assert.ok(await dialog.locator('.body').evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
    await shot('personal-permissions-mobile')
    await btn('群规则').click()
    assert.ok(await field('读取近期讨论，支持群聊总结').isChecked())
    assert.equal(await field('默认总结回看天数').inputValue(), '7')
    assert.equal(await field('默认总结消息条数').inputValue(), '45')
    assert.ok(await dialog.locator('.body').evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
    await shot('default-group-mobile')
    await dialog.getByRole('button', { name: '能力与权限', exact: true }).click()
    await group.click()
    await defaults.click()
    await btn('保存智能体').click()
    await close()
    assert.equal(store.bots.get(personalId)?.rules[0].activity, 'quiet')
    await openPermissions()
    assert.ok(!(await defaults.isChecked()))
    assert.ok(!(await group.isChecked()))
    await group.click()
    await btn('保存智能体').click()
    await close()
    assert.equal(store.bots.get(personalId)?.rules[0].activity, 'mention')
    assert.equal(store.bots.get(personalId)?.rules[0].groupContext, false)
    await openPermissions()
    const result = hub.receive({
      platform: 'feishu',
      id: key(),
      chat: 'other',
      group: true,
      sender: 'owner',
      mention: true,
      text: '!启用群助手',
    })
    assert.match(result!, /已启用/)
    await dialog.getByRole('alert').waitFor()
    assert.ok(await btn('保存智能体').isDisabled())
    await btn('关闭').click()
    await close()
    await openPermissions()
    await dialog.getByText('已启用 2 个群').waitFor()
    await dialog
      .getByText(/读取近期讨论$/)
      .last()
      .waitFor()
    await btn('关闭').click()
    console.log('默认群规则无群 ID 保存、单群例外、静默与恢复、飞书指令更新保护、窄屏和团队授权已验证。')
    console.log(
      '浏览器已验证仅飞书配置、从接入页创建智能体、反向绑定、凭据留空、确认后连接、模拟私聊自动答复、飞书应用切换和失败保留、断开、刷新和窄屏移除。未访问外部平台。',
    )
  }
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
  app.server.closeAllConnections()
  await app.close()
  store.db.close()
  rmSync(directory, { recursive: true, force: true })
}
