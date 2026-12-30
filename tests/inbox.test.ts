import test from 'node:test'
import assert from 'node:assert/strict'
import { Hub } from '../server/hub.ts'
import { Store, secret } from '../server/store.ts'
import { previewBridge } from '../server/bridge-preview.ts'
import { visible } from '../server/bridge.ts'
import type { RemoteIndex } from '../shared.ts'
import {
  entries,
  groups,
  needsAction,
  projectName,
  sections,
  shortList,
  moveBeforeOrAfter,
} from '../src/sessions.ts'

async function fixture() {
  const hub = new Hub(new Store(':memory:', secret()))
  const me = hub.store.accounts.get('admin')!
  hub.claim('dev', {
    host: 'local',
    agents: ['codex'],
    projects: [{ name: 'web-console', branch: 'main' }],
  })
  const local = hub.create(me, { agent: 'codex', project: 'web-console', title: '轻量会话' })
  const archived = hub.create(me, { agent: 'codex', project: 'web-console', title: '旧任务' })
  hub.update(archived, { archived: true })
  previewBridge(hub, [])
  const data = hub.view(me)
  const bridge = hub.bridge.get('admin')!
  const index = (await bridge.run({ op: 'index' })) as RemoteIndex
  return { local, data, index, archived, bridge }
}

test('项目列表保留同 ID 的不同执行端，以待处理分组优先，可按设备、平台和模型搜索', async () => {
  const { data, index, local } = await fixture()
  index.sessions[0].id = local.id
  index.sessions[0].nativeId = 'native-abcd'
  index.sessions[0].links = ['feishu']
  const rows = entries(data, index)
  const all = groups(rows, '全部', '')
  assert.equal(all.length, 3)
  assert.equal(all[0][1][0].project, 'web-console')
  assert.equal(all[0][1][0].state, 'pending')
  const matching = all.filter(([, items]) => items[0].project === 'web-console')
  assert.equal(matching.length, 2)
  assert.deepEqual(
    new Set(matching.flatMap(([, items]) => items.map((r) => r.key))),
    new Set(['local/' + local.id, 'remote/' + local.id]),
  )
  assert.equal(rows.filter(needsAction).length, 1)
  assert.equal(groups(rows, '待处理', '')[0][1][0].remote, true)
  for (const term of ['dev-server', '飞书', 'gpt-5.4', '/srv/web-console', 'native-abcd']) {
    const found = groups(rows, '全部', term).flatMap(([, v]) => v)
    assert.equal(found.length, 1)
    assert.equal(found[0].remote, true)
  }
  assert.equal(projectName('C:\\repos\\demo\\'), 'demo')
  assert.equal(projectName('/srv/demo/'), 'demo')
})
test('归档和咨询分别筛选，失去远程权限后不会继续展示旧索引', async () => {
  const { data, index, local, bridge } = await fixture()
  data.sessions.push({
    ...local,
    id: 'bot-only',
    title: '常见问题',
    bot: 'guide',
    agent: undefined,
    project: undefined,
  })
  await bridge.run({ op: 'action', id: 'web-console', action: 'archive' })
  const fresh = (await bridge.run({ op: 'index' })) as RemoteIndex
  const rows = entries(data, fresh)
  const archived = groups(rows, '归档', '')
  assert.equal(archived.length, 2)
  assert.equal(archived.flatMap(([, items]) => items).length, 2)
  assert.equal(groups(rows, '咨询', '')[0][1][0].id, 'bot-only')
  assert.equal(groups(rows, '全部', '旧任务')[0][1][0].archived, true)
  assert.equal(rows.filter(needsAction).length, 0)
  assert.equal(
    entries({ ...data, bridge: undefined }, index).some((r) => r.remote),
    false,
  )
})
test('私聊消息显示对应渠道，普通网页消息不冒用平台来源', () => {
  const base = { id: 'm', seq: 1, createdAt: 7, content: { role: 'user', content: 'hello' } }
  assert.equal(visible(base)?.source, undefined)
  assert.equal(visible({ ...base, localId: 'egri-feishu-123' })?.source, 'feishu')
  assert.equal(visible({ ...base, localId: 'egri-unrelated-123' })?.source, undefined)
})

test('暂停的队列在待处理里保留，恢复后只在会话列表显示数量', async () => {
  const { data, index } = await fixture()
  const session = index.sessions[0]
  session.pending = 0
  session.queuedCount = 2
  session.queuePaused = true
  const rows = () => entries(data, index).filter((row) => row.remote && row.id === session.id)
  assert.equal(groups(rows(), '待处理', '')[0][1][0].queuedCount, 2)
  session.queuePaused = false
  assert.equal(rows()[0].queuedCount, 2)
  assert.deepEqual(groups(rows(), '待处理', ''), [])
})

test('按设备和完整目录拆分同名项目，空项目可以直接新建，置顶只出现一次', async () => {
  const { data, index } = await fixture()
  const [example] = index.sessions
  const device = index.machines[0]
  const dirs = ['/company/docs', '/team/docs', '/other']
  const source = {
    machines: [{ ...device, roots: dirs }],
    sessions: dirs.slice(0, 2).map((directory, i) => ({
      ...example,
      id: 's' + i,
      machine: device.id,
      directory,
      pending: 0,
      updated: 100 - i,
    })),
  }
  const snapshot = { ...data, sessions: [], projects: [] }
  const rows = entries(snapshot, source)
  const prefs = { layout: 'projects' as const, pins: [rows[1].key], collapsed: [] }
  const blocks = sections(rows, snapshot, source, '全部', '', prefs)
  assert.deepEqual(
    blocks.map((b) => b.title),
    ['置顶', 'docs', 'docs', 'other', '最近'],
  )
  assert.deepEqual(
    blocks.slice(1, 3).map((b) => b.hint),
    ['company', 'team'],
  )
  assert.deepEqual(
    blocks.flatMap((b) => b.items.map((i) => i.id)),
    ['s1', 's0'],
  )
  assert.deepEqual(
    blocks.slice(1, -1).map((b) => b.start?.directory),
    dirs,
  )
  assert.equal(blocks[2].start?.agent, example.agent)
  assert.equal(sections(rows, snapshot, source, '全部', 'team', prefs)[0].items[0].id, 's1')
  assert.deepEqual(sections(rows, snapshot, source, '归档', '', prefs), [])
  const recent = sections(rows, snapshot, source, '全部', '', { ...prefs, layout: 'recent' })
  assert.deepEqual(
    recent.map((b) => b.title),
    ['置顶', 'docs', 'docs', 'other', '最近'],
  )
  assert.deepEqual(
    recent.flatMap((b) => b.items.map((i) => i.id)),
    ['s1', 's0'],
  )
  assert.deepEqual(
    recent.at(-1)?.items.map((i) => i.id),
    ['s0'],
  )
  // Approvals, new replies and changed session arrival order must not move a folder.
  source.sessions[1].updated = 12345
  source.sessions[1].pending = 1
  const reordered = entries(snapshot, source)
  const projects = sections(reordered, snapshot, source, '全部', '', { ...prefs, pins: [] })
  assert.deepEqual(
    projects.slice(0, -1).map((b) => b.path),
    dirs,
  )
  const order = projects.slice(0, -1).map((b) => b.key)
  const projectOrder = moveBeforeOrAfter(order, order[2], order[0], false)
  const moved = sections(reordered, snapshot, source, '全部', '', { ...prefs, projectOrder })
  assert.deepEqual(
    moved.slice(1, -1).map((b) => b.path),
    [dirs[2], dirs[0], dirs[1]],
  )
  assert.deepEqual(moveBeforeOrAfter(projectOrder, order[2], order[1], true), order)
  assert.equal(moveBeforeOrAfter(order, 'stale', order[0], true), order)
})

test('项目预览始终保留当前会话、运行任务、待审批和暂停队列', async () => {
  const { data, index, local } = await fixture()
  const source = entries(data, index).find((row) => row.key === 'local/' + local.id)!
  const rows = Array.from({ length: 12 }, (_, i) => ({ ...source, key: String(i), state: 'idle' as const }))
  const list: ReturnType<typeof entries> = rows
  list[6].state = 'pending'
  list[7].state = 'running'
  list[9].queuePaused = true
  assert.deepEqual(
    shortList(list, '11', false).map((x) => x.key),
    ['0', '1', '2', '3', '4', '6', '7', '9', '11'],
  )
  assert.equal(shortList(list, '11', true).length, 12)
})
