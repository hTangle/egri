// Explicit, one temporary native conversation per requested CLI. No channel connections.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { nativeAgents } from '../shared.ts'
import { selectCodex } from '../server/local-codex.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { Store, secret } from '../server/store.ts'
const names = { claude: 'AskUserQuestion', opencode: 'question', codex: 'request_user_input' }
const agents = nativeAgents.filter((a) => process.argv.slice(2).includes(a))
if (!agents.length) throw Error('请明确指定要实测的 CLI')
for (const agent of agents) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'egri-qa-')))
  const store = new Store(':memory:', secret())
  const runtime = new Runtime(store, {
    roots: [dir],
    files: {
      claude: 'claude',
      opencode: 'opencode',
      codex: selectCodex(process.env.PATH ?? '', process.env.EGRI_CODEX_BIN).file,
    },
  })
  try {
    execFileSync('git', ['init', '-q', dir])
    const { id } = runtime.request({ op: 'spawn', id: 'local', directory: dir, agent }) as { id: string }
    const text =
      agent === 'opencode'
        ? 'Use the built-in question tool now to ask me to pick either Ocean or Forest as the default theme for this project. Wait for the answer. After the tool returns respond with only the selected label. Do not use any other tools or read or modify files.'
        : '请现在只调用一次 ' +
          names[agent] +
          ' 工具向我提一个单选问题“选择哪种颜色？”，提供两个选项“松绿”和“海蓝”，请不要替我选择。收到回答后仅输出所选颜色。若工具不可用，只回复“不可用”。不要调用其他工具、读写文件或联网。'
    await runtime.request({ op: 'send', id, text })
    const expected = agent === 'opencode' ? 'Forest' : '海蓝'
    const end = Date.now() + 85000
    let answered = false
    while (runtime.detail(id).session.thinking && Date.now() < end) {
      const req = runtime.approvals(id)[0]
      if (req) {
        const choice = req.questions?.[0].options.findIndex((x) => x.label.includes(expected)) ?? -1
        if (answered || !req.questions || req.questions.length !== 1 || choice < 0) break
        await runtime.request({ op: 'answer', id, request: req.id, answers: [{ selected: [choice] }] })
        answered = true
      }
      await wait(120)
    }
    const { session, messages } = runtime.detail(id)
    const received = messages
      .filter((m) => m.role === 'agent')
      .at(-1)
      ?.text.includes(expected)
    const error = messages.some((m) => m.role === 'error')
    console.log(agent, {
      answered,
      received,
      finished: !session.thinking,
      error,
      tools: messages.filter((m) => m.role === 'tool').length,
    })
    if (!answered || !received || session.thinking || error) process.exitCode = 1
  } finally {
    await runtime.shutdown()
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
}
