// Explicit real-provider check. One user request per selected CLI, in temporary projects.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { nativeAgents } from '../shared.ts'
import { selectCodex } from '../server/local-codex.ts'
import { Store, secret } from '../server/store.ts'
import { Runtime } from '../server/runtime/manager.ts'

const agents = [...new Set(process.argv.slice(2))]
if (!agents.length || !agents.every((name) => nativeAgents.some((a) => a === name)))
  throw Error('请明确指定要实测的 CLI')
const input =
  '{\n  "status": 429,\n  "retry_after": 30\n}\n接口返回以上内容时应该怎么重试？用一句中文简要回答，不要调用任何工具、联网或读写文件。'
for (const agent of agents) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-title-')))
  const store = new Store(':memory:', secret())
  const runtime = new Runtime(store, {
    roots: [dir],
    files: {
      claude: 'claude',
      codex: selectCodex(process.env.PATH ?? '', process.env.EGRI_CODEX_BIN).file,
      opencode: 'opencode',
    },
  })
  let phase = '初始化'
  try {
    execFileSync('git', ['init', '-q', dir])
    const { id } = runtime.request({ op: 'spawn', agent, id: 'local', directory: dir }) as { id: string }
    let early = false,
      beforeAnswer = false,
      leaked = false,
      live = 0
    const stop = runtime.subscribe(id, (m) => {
      if (!m && !early) {
        const current = runtime.detail(id).session
        early = current.thinking && /重试|请求|限流|429|接口|退避/.test(current.title)
        beforeAnswer = early && !live
      }
      if (m?.role !== 'agent') return
      if (m.live) live++
      if (/<!--|egri-title|Egri 会话元数据/i.test(m.text)) leaked = true
    })
    phase = '执行'
    await runtime.request({ op: 'send', id, text: input })
    const end = Date.now() + 85000
    while (runtime.detail(id).session.thinking && Date.now() < end) {
      if (runtime.approvals(id).length) throw Error()
      await sleep(150)
    }
    stop()
    const { session, messages } = runtime.detail(id)
    const answer = messages.find((m) => m.role === 'agent')
    const calls = store.db.prepare('SELECT count(*) AS n FROM calls WHERE session=?').get(id)?.n
    console.log(agent, {
      generated: !session.title.startsWith('未命名') && !session.thinking,
      titleLength: session.title.length,
      relevant: /重试|请求|限流|429|接口|退避/.test(session.title),
      live,
      early,
      beforeAnswer,
      leaked,
      calls,
      answerLength: answer?.text.length,
      error: messages.some((m) => m.role === 'error'),
    })
    if (
      session.thinking ||
      !answer ||
      messages[0].text !== input ||
      leaked ||
      !early ||
      calls !== 1 ||
      messages.some((m) => m.role === 'tool' || m.role === 'error')
    )
      throw Error()
    phase = '标题'
    if (!/重试|请求|限流|429|接口|退避/.test(session.title)) throw Error()
    phase = '原生同步'
    const sync = (await runtime.request({ op: 'syncNative', id })) as { added: number }
    if (sync.added !== 0) throw Error()
    console.log(agent, '核对原生历史通过')
  } catch {
    console.error(agent, phase, '未通过')
    process.exitCode = 1
  } finally {
    await runtime.shutdown()
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
}
