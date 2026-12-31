// Real CLI → browser → CLI. All credentials and browser state stay local.
import { execFile, execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { nativeAgents } from '../shared.ts'
import type { RemoteDetail } from '../shared.ts'
import { selectCodex } from '../server/local-codex.ts'
import { agentEnv } from '../server/runtime/execute.ts'
import { browserHistory } from './history-browser.ts'
import { withRuntime } from './runtime-server.ts'

const selected = new Set(process.argv.slice(2))
const agents = nativeAgents.filter((a) => selected.has(a))
if (!agents.length || agents.length !== selected.size) throw Error('请显式指定要实际调用的 CLI')
const port = process.env.EGRI_NATIVE_PORT || '43777'
const url = 'http://127.0.0.1:' + port
const root = realpathSync(mkdtempSync(join(tmpdir(), 'egri-history-live-')))
const home = join(root, 'state')
const targets = agents.map((agent) => {
  const directory = join(root, agent)
  execFileSync('git', ['init', '-q', directory])
  return { agent, directory, code: 'RECALL-' + randomBytes(6).toString('hex'), nativeId: '', id: '' }
})
type Target = (typeof targets)[number]
async function cli(t: Target) {
  const { agent, directory: cwd, nativeId, code } = t
  const prompt = nativeId
    ? 'Reply only EXTERNAL-OK. No tools or file access.'
    : 'Remember ' + code + ' for my next turn. Reply only SEED-OK. No tools or file access.'
  const file =
    agent === 'codex' ? selectCodex(process.env.PATH ?? '', process.env.EGRI_CODEX_BIN).file : agent
  if (!file) throw Error('CLI 不可用')
  const args =
    agent === 'claude'
      ? ['-p', '--verbose', '--output-format', 'stream-json', ...(nativeId ? ['--resume', nativeId] : [])]
      : agent === 'codex'
        ? ['exec', '--sandbox', 'read-only', ...(nativeId ? ['resume', nativeId] : []), '--json', '-']
        : ['run', '--format', 'json', ...(nativeId ? ['--session', nativeId] : []), prompt]
  const raw = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        cwd,
        env: { ...agentEnv(process.env), PWD: cwd },
        encoding: 'utf8',
        timeout: 160000,
        maxBuffer: 8 * 1024 * 1024,
      },
      (err, stdout) => (err ? reject(Error('CLI 调用失败')) : resolve(stdout)),
    )
    child.stdin?.on('error', () => reject(Error('CLI 输入失败')))
    child.stdin?.end(agent === 'opencode' ? undefined : prompt)
  })
  const rows = raw
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  const id = rows.map((r) => r.session_id || r.thread_id || r.sessionID || r.part?.sessionID).find(Boolean)
  if (!id || (nativeId && nativeId !== id) || !raw.includes(nativeId ? 'EXTERNAL-OK' : 'SEED-OK'))
    throw Error('原生 CLI 未返回预期的会话或答案')
  t.nativeId = id
}
async function all(work: (t: Target) => Promise<void>) {
  const results = await Promise.allSettled(targets.map(work))
  for (const [i, res] of results.entries())
    if (res.status === 'rejected') {
      const error = res.reason
      const site = String(error?.stack)
        .split('\n')
        .find((line) => line.includes('tests/'))
        ?.split('tests/')
        .pop()
      console.error(targets[i].agent, '未通过', error?.name, site)
      process.exitCode = 1
    }
  if (process.exitCode) throw Error('原生历史验证未通过')
}
try {
  const browser = await chromium.launch({
    headless: true,
    channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
  })
  try {
    await all(cli)
    await withRuntime(
      home,
      port,
      targets.map((t) => t.directory),
      async (token) => {
        await all(async (t) => {
          t.id = await browserHistory(browser, url, token, t)
        })
      },
    )
    await all(cli)
    await withRuntime(
      home,
      port,
      targets.map((t) => t.directory),
      async (token) => {
        const ctx = await browser.newContext({ locale: 'zh-CN' })
        try {
          const login = await ctx.request.post(url + '/api/login', { data: { token } })
          if (!login.ok()) throw Error('测试登录失败')
          await all(async (t) => {
            const call = async (op: string) =>
              ctx.request.post(url + '/api/runtime', { data: { op, id: t.id } })
            const stale = await ctx.request.post(url + '/api/runtime', {
              data: { op: 'send', id: t.id, text: 'Do not use tools. Reply only STALE.' },
            })
            if (stale.status() !== 409 || !(await stale.json()).error.includes('新消息'))
              throw Error('未拦截过时上下文')
            const page = await ctx.newPage()
            await page.goto(url + '/#remote/' + t.id)
            await page.getByRole('button', { name: '更多操作' }).click()
            await page.locator('.popover').getByRole('button', { name: '会话设置' }).click()
            const synced = page.waitForResponse(
              (r) => r.url().endsWith('/api/runtime') && r.request().postDataJSON()?.op === 'syncNative',
            )
            await page.getByRole('button', { name: '同步原生记录' }).click()
            const added = await (await synced).json()
            await page.getByRole('dialog').getByRole('button', { name: '关闭' }).click()
            await page.locator('.assistant .answer').filter({ hasText: 'EXTERNAL-OK' }).waitFor()
            await page.close()
            const again = await (await call('syncNative')).json()
            const d = (await (await call('detail')).json()) as RemoteDetail
            if (
              added.added !== 2 ||
              again.added !== 0 ||
              d.session.nativeId !== t.nativeId ||
              d.messages.filter((m) => m.role === 'agent' && m.text.includes('EXTERNAL-OK')).length !== 1
            )
              throw Error('重启后追加去重失败')
            console.log(t.agent, '原生 CLI 追加后重启，首次同步 2 条，再次同步 0 条')
          })
        } finally {
          await ctx.close()
        }
      },
    )
  } finally {
    await browser.close()
  }
  rmSync(root, { recursive: true, force: true })
} catch {
  console.error('独立测试目录保留在', root)
  process.exitCode = 1
}
