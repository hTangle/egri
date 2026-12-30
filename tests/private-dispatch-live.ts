// Opt-in. Real Claude CLI and provider, empty disposable project, isolated IM transport.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { privateFixture, until } from './private-dispatch-fixture.ts'
import { personalAssistant } from '../server/assistant.ts'

const file = process.env.EGRI_TEST_CLAUDE
const model = process.env.EGRI_TEST_MODEL
assert.ok(file && model, '请指定 EGRI_TEST_CLAUDE 及 EGRI_TEST_MODEL')
const f = await privateFixture(
  async (job, signal, progress) => {
    const action = job.readAccess?.dispatch
    if (action) {
      const select = action.call
      action.call = async (input) => {
        const ref = input as { agent?: string; project?: unknown }
        console.log({
          claude: ref?.agent === 'claude',
          project: typeof ref?.project,
          one: ref?.project === 1,
        })
        return select(input)
      }
    }
    const answer = await personalAssistant(job, signal, progress)
    if (answer.error) console.log({ failure: answer.failure ?? 'unknown' })
    return answer
  },
  undefined,
  model,
  file,
)
const marker = randomUUID().slice(0, 12)
try {
  writeFileSync(join(f.directory, 'sample.txt'), marker)
  f.submit(
    'live',
    '请在 egri-playground 项目执行一次编程验证任务。只用 Read 检查当前目录的 sample.txt 并仅回复其中的标记。不要修改文件、外发或记忆。',
  )
  await until(() => !!f.cards.length || !!f.texts.length, 135000)
  console.log({
    proposal: f.cards.length,
    steps: f.store.history(f.session, 1)[0].steps?.filter((x) => x.includes('egri_dispatch')).length,
  })
  assert.equal(f.cards.length, 1)
  assert.equal((await f.decide(0)).toast.type, 'success')
  await until(() => f.texts.length >= 2 || f.cards.length > 1, 100000)
  if (f.cards[1]) {
    const id = f.runtime.index().sessions[0].id
    const [request] = f.runtime.approvals(id)
    const allowed =
      request.tool === 'Read' &&
      resolve(f.directory, JSON.parse(request.args).file_path) === join(f.directory, 'sample.txt')
    console.log({ readOnly: allowed, tool: request.tool })
    await f.decide(1, allowed ? 'allow' : 'reject')
    assert.ok(allowed)
    await until(() => f.texts.length >= 2 || f.cards.length > 2, 60000)
  }
  console.log({
    cli: f.runtime.index().sessions[0]?.agent,
    cards: f.cards.length,
    replies: f.texts.length,
    returned: f.texts.some((x) => x.includes(marker)),
  })
  assert.ok(f.texts.some((x) => x.includes(marker)))
} finally {
  await f.cleanup()
}
