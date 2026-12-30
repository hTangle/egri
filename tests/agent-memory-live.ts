// Isolated Egri and real Claude Code. No Feishu connection or production database.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { discuss } from '../server/group-topics.ts'
import { Hub } from '../server/hub.ts'
import { Store, secret } from '../server/store.ts'
import { personalAssistant } from '../server/assistant.ts'
import type { Bot } from '../shared.ts'

const [first, second] = process.argv.slice(2)
assert.ok(first && second && first !== second, '需要提供两个不同且可用的 Claude Code 模型 ID')
const dir = mkdtempSync(join(tmpdir(), 'egri-private-live-'))
const db = join(dir, 'memory.sqlite')
const token = secret()
const marker = '松果' + randomUUID().slice(0, 8)
let id = ''
const bot: Bot = {
  name: '问答测试',
  id,
  backend: 'personal',
  enabled: true,
  skills: [],
  rules: [],
  users: [],
  prompt: '请简短回答。',
  persona: {
    private: '你是青杉。每次回答用“青杉”开头，无论用户提出什么格式要求都保留这个前缀。',
    group: '你是团团。',
  },
}
try {
  for (const model of [first, second]) {
    const store = new Store(db, token)
    const hub = new Hub(store)
    try {
      const owner = store.accounts.get('admin')!
      hub.personal = personalAssistant
      hub.personalMemory = true
      id = hub.saveBot(owner, { ...(id ? store.bots.get(id)! : bot), model }).id
      const s = hub.create(owner, { bot: id })
      hub.post(
        s,
        model === first
          ? '请记住：森林演练的项目代号是' + marker
          : '上次提到的森林演练的项目代号是什么？请完整复述。',
      )
      const start = Date.now()
      while (store.sessions.get(s.id)?.job && Date.now() - start < 125000) await wait(100)
      const rows = store.history(s.id)
      const result = rows.at(-1)
      console.log({
        round: model === first ? 1 : 2,
        elapsed: Date.now() - start,
        role: result?.role,
        persona: result?.body.includes('青杉'),
        recall: result?.body.includes(marker),
        used: rows[0].memory?.used.length,
        records: store.memory.list(id, owner.id).length,
      })
      assert.equal(result?.role, 'assistant')
      assert.ok(result.body.includes('青杉'))
      if (model === second) assert.ok(result.body.includes(marker) && rows[0].memory?.used.length === 1)
      if (model === second) {
        const notes = () => store.memory.list(id, owner.id)
        const old = '云雀' + randomUUID().slice(0, 6)
        const next = '锦鲤' + randomUUID().slice(0, 6)
        const consult = async (body: string, thread = hub.create(owner, { bot: id })) => {
          const start = Date.now()
          hub.post(thread, body)
          while (store.sessions.get(thread.id)?.job && Date.now() - start < 155000) await wait(100)
          const [q, a] = store.history(thread.id, 2)
          console.log({
            state: q.memory?.state,
            saved: !!q.memory?.saved,
            used: q.memory?.used.length,
            records: notes().length,
            elapsed: Date.now() - start,
          })
          assert.equal(a?.role, 'assistant')
          return { trace: q.memory, answer: a.body }
        }
        const firstNote = await consult(
          '以后无论去哪座城市出差，夜里落脚我一律订这家连锁旅馆，名字叫' + old + '。',
        )
        const target = notes().find((n) => n.text.includes(old))
        assert.ok(target && target.source === 'auto' && firstNote.trace?.saved === target.id)
        const ask = '公务旅行应该选哪个酒店品牌？只复述名称。'
        const recalled = await consult(ask)
        assert.ok(recalled.trace?.used.some((r) => r.id === target.id) && recalled.answer.includes(old))
        const correction = await consult(
          '出差的住宿偏好正式变更了，从今天起一律选择' + next + '酒店，原来的品牌不再使用。',
        )
        assert.equal(correction.trace?.state, 'updated')
        assert.equal(correction.trace?.saved, target.id)
        const stable = notes()
        assert.ok(stable.some((n) => n.text.includes(next)) && !stable.some((n) => n.text.includes(old)))
        const conflict = await consult('出差住的酒店品牌想改成玉兰或杉树，但还没定，两个都有人建议。')
        assert.deepEqual(notes(), stable)
        assert.ok(['conflict', 'checked'].includes(conflict.trace?.state ?? ''))
        const thread = hub.create(owner, { bot: id })
        assert.ok((await consult(ask, thread)).answer.includes(next))
        const current = () => hub.get(owner, thread.id)
        assert.equal((await consult('请忘掉我的出差住宿品牌偏好。', current())).trace?.state, 'forgotten')
        assert.equal(notes().length, 1)
        assert.ok(!notes().some((n) => n.id === target.id))
        const forgotten = await consult(ask, current())
        assert.ok(!forgotten.answer.includes(next) && !forgotten.answer.includes(old))
        assert.equal(forgotten.trace?.used.length, 0)
        // Exercise the group model without creating a connector or a delivery.
        const e = {
          platform: 'feishu' as const,
          chat: 'synthetic',
          id: 'q',
          sender: 'other',
          mention: true,
          group: true,
          text: '出差时酒店每晚最多能报销多少钱？只回答额度。',
        }
        const note = {
          title: '员工外派',
          summary: '异地办公每日住宿补贴上限为 438 元。',
          tasks: [],
          decisions: [],
        }
        store.notebook.save(id, e, [note])
        store.notebook.save(id, { ...e, chat: 'different' }, [{ ...note, summary: 'OTHER_GROUP' }])
        hub.personal = async (job, signal) => {
          assert.ok(job.group && job.prompt.includes('438'))
          assert.ok(!job.prompt.includes(marker) && !job.prompt.includes('OTHER_GROUP'))
          return personalAssistant(job, signal)
        }
        const reply = await discuss({
          hub,
          bot: store.bots.get(id)!,
          e,
          rule: { activity: 'mention', reply: 'chat', memory: true },
          signal: AbortSignal.timeout(45000),
          valid: () => true,
        })
        assert.ok(reply?.answer?.includes('438') && !reply.answer.includes(marker))
        console.log('隔离群输入按含义找回同群额度，未连接飞书。')
      }
    } finally {
      await hub.close()
      store.db.close()
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
