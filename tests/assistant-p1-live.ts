// Opt-in CLI run. No platform client, real project or persistent database.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { personalAssistant } from '../server/assistant.ts'
import { AssistantRetrieval } from '../server/assistant-retrieval.ts'
import { Hub } from '../server/hub.ts'
import { Store, secret, key } from '../server/store.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { CodeSharing } from '../server/code/sharing.ts'
import { feishuHistory } from '../server/feishu-history.ts'
import type { Source } from '../shared.ts'
import { deviceModel } from './device-model.ts'
import { codeProject } from './code-project.ts'

const dir = mkdtempSync(join(tmpdir(), 'egri-assistant-p1-'))
const store = new Store(':memory:', secret())
const hub = new Hub(store)
const owner = store.accounts.get('admin')!
let gateway: Awaited<ReturnType<typeof deviceModel>> | undefined
let runtime: Runtime | undefined
let project: ReturnType<typeof codeProject> | undefined
try {
  gateway = await deviceModel(dir, 'claude', 3)
  symlinkSync(gateway.cli, join(dir, 'claude'))
  process.env.PATH = dir + ':/usr/bin:/bin'
  process.env.HOME = join(dir, 'isolated')
  process.env.TMPDIR = dir
  project = codeProject()
  runtime = new Runtime(store, { roots: [project.directory], files: { claude: gateway.cli } })
  hub.sharing = new CodeSharing(hub, runtime)
  hub.retrieval = new AssistantRetrieval()
  const model = 'auto/deepseek-v4.1-flash-1214[1m]'
  const deadline = AbortSignal.timeout(120000)
  const progress: string[] = []
  const replies: string[] = []
  hub.send = async (to, text) => {
    assert.ok(to.group && to.chat === 'synthetic')
    replies.push(text)
  }
  hub.personal = async (job, signal, onStep) => {
    assert.equal(job.botModel, model)
    assert.ok(job.group && !job.readAccess && !job.nativeSkills && !job.schedule)
    const input = JSON.parse(job.prompt)
    if (!progress.length) {
      assert.ok(input.passages?.length > 0 && job.prompt.includes(project!.marker))
      assert.doesNotMatch(job.prompt, /WORKTREE|STAGED/)
    }
    if (progress.length === 1) assert.equal(input.history.length, 32)
    if (progress.length === 2) assert.equal(input.history.length, 0)
    const result = await personalAssistant(job, AbortSignal.any([signal, deadline]), onStep)
    assert.ok(!result.error)
    const parsed = JSON.parse(result.answer!.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''))
    console.log('decision', {
      action: parsed.action,
      participation: parsed.participation,
      discussion: parsed.discussion,
    })
    progress.push(parsed.action)
    return result
  }
  const { id } = hub.saveBot(owner, {
    id: '',
    name: '隔离问答',
    enabled: true,
    users: [],
    skills: [],
    rules: [],
    backend: 'personal',
    prompt: '简短回答。',
    model,
    defaultGroupRule: {
      activity: 'mention',
      participation: 'low',
      reply: 'auto',
      groupContext: true,
      summaryDays: 7,
      summaryLimit: 32,
      memory: false,
    },
  })
  hub.platformBots.feishu = id
  store.repositoryAccess.put({
    id,
    revision: key(),
    repositories: [
      {
        directory: project.directory,
        name: 'billing',
        description: '发票 invoice',
        commit: project.sha,
        visible: true,
        members: [],
        groups: [],
      },
    ],
  })
  const now = Date.now() - 1000
  function message(text: string, mention = true): Source {
    return {
      id: key(),
      platform: 'feishu',
      group: true,
      chat: 'synthetic',
      sender: 'guest',
      mention,
      created: now,
      text,
    }
  }
  async function expectReply(e: Source, n: number) {
    await hub.inbound(e)
    while (progress.length < n) await wait(30, undefined, { signal: deadline })
    for (let attempt = 0; attempt < 30 && replies.length < n; attempt++)
      await wait(30, undefined, { signal: deadline })
    assert.equal(replies.length, n)
    assert.equal(progress.length, n)
    gateway!.assertUsed(n)
    await hub.inbound(e)
    return replies[n - 1]
  }

  const query = message('想沿着开票这条链路追到最后的返回值')
  const code = await expectReply(query, 1)
  assert.ok(
    hub.retrieval.get(query) &&
      progress[0] === 'code' &&
      code.includes(project.marker) &&
      code.includes(project.path + ':'),
  )
  console.log('PASS indirect repository question with verified source')
  let pages = 0
  const earlier = feishuHistory(
    {
      async list(req) {
        pages++
        const older = !!req!.params.page_token
        return {
          data: {
            items: Array.from({ length: older ? 2 : 30 }, (_, i) => ({
              message_id: key(),
              chat_id: 'synthetic',
              sender: { id: 'guest2', sender_type: 'user', id_type: 'open_id' },
              create_time: String(now - (older ? 3 * 86400000 : 0) - (i + 1) * 1000),
              msg_type: 'text',
              body: {
                content: JSON.stringify({ text: older ? '上线时间最终确定为周四。' : '测试进度正常。' }),
              },
            })),
            has_more: !older,
            page_token: older ? undefined : 'next',
          },
        }
      },
    },
    deadline,
  )
  hub.readGroup = earlier
  const history = await expectReply(
    message('我出差错过了讨论，大家最后拍板的上线日期是哪天？请附上出处。'),
    2,
  )
  assert.ok(pages === 2 && history.includes('周四') && history.includes('北京时间'))
  console.log('PASS two pages, one generation, earlier decision cited')
  hub.readGroup = async () => []
  await hub.inbound(message('今天晚上大家都去吃什么？', false))
  gateway.assertUsed(2)
  const support = await expectReply(
    message('劳驾各位给支个招，项目启动时报 EADDRINUSE，该从哪下手', false),
    3,
  )
  assert.match(support, /端口|port/i)
  assert.equal(store.groupRequests.all().length, 0)
  assert.equal(store.ledger.report('*').rows.length, 3)
  console.log('PASS quiet small talk, help answered once, duplicates suppressed')
} finally {
  try {
    await hub.close()
    await runtime?.shutdown()
    store.db.close()
    await gateway?.close()
  } finally {
    project?.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
}
