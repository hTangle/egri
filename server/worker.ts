import { hostname } from 'node:os'
import { basename, resolve } from 'node:path'
import { mkdtempSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { execFileSync } from 'node:child_process'
import { timeoutDefaults, timeoutBounds } from '../timeouts.ts'
import type { Agent, Job } from '../shared.ts'
import { WorkerActivity } from './runtime/native-work.ts'
import { executionDeadline } from './execution-deadline.ts'
import { failureNotices } from './reply-progress.ts'
import { assistantModels } from './assistant-models.ts'
import { branch, execute, discoverModels } from './runner.ts'

const env = process.env
const url = env.EGRI_URL || 'http://127.0.0.1:3000'
const bot = process.argv.includes('--bot')
const token = bot ? env.BOT_WORKER_KEY : env.DEV_WORKER_KEY
if (!token || token.length < 32) throw new Error('请先配置执行端密钥')
const dirs = bot
  ? []
  : (env.PROJECTS || '')
      .split(',')
      .filter(Boolean)
      .map((p) => realpathSync(resolve(p.trim())))
const projects = dirs.map((path) => ({ name: basename(path), branch: branch(path) }))
if (!bot && (!dirs.length || new Set(projects.map((p) => p.name)).size !== dirs.length))
  throw new Error('请设置 PROJECTS，项目目录名不能重复')
const agents: Agent[] = (bot ? (['claude'] as const) : (['codex', 'claude'] as const)).filter((bin) => {
  try {
    execFileSync(bin, ['--version'], { timeout: 8000, stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})
if (!agents.length) throw new Error('未找到可用的 CLI')
const host = hostname()
// Only advertise IDs from the isolated assistant environment, never user picker labels.
const models = bot
  ? {
      claude: await assistantModels('claude', false)
        .then(({ models }) => models.slice(0, 100).map(({ id }) => ({ id, efforts: [] })))
        .catch(() => {
          console.warn('未能读取咨询模型目录，仍可手动指定模型 ID')
          return []
        }),
    }
  : discoverModels(agents)
async function call(path: string, input: object) {
  const request = await fetch(new URL('/worker/' + path, url), {
    method: 'POST',
    signal: AbortSignal.timeout(8000),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify(input),
  })
  if (!request.ok) throw new Error('执行端连接失败 ' + request.status)
  return await request.json()
}
async function run(job: Job) {
  const controller = new AbortController()
  const address = { session: job.session, id: job.id }
  async function pulse(step?: string) {
    try {
      const res = (await call('pulse', { ...address, step })) as { active: boolean }
      if (!res.active) controller.abort()
    } catch {
      controller.abort()
    }
  }
  await pulse()
  if (controller.signal.aborted) return
  const timer = setInterval(() => void pulse(), 1500)
  const cwd = bot ? mkdtempSync(joinTmp()) : dirs[projects.findIndex((p) => p.name === job.project)]
  const idle = new AbortController()
  const kind = bot ? 'teamIdleMinutes' : 'workerMaxMinutes'
  const [min, max] = timeoutBounds[kind]
  const minutes = job.workerMinutes ?? timeoutDefaults[kind]
  const duration =
    Number.isInteger(minutes) && minutes >= min && minutes <= max ? minutes : timeoutDefaults[kind]
  const activity = new WorkerActivity()
  const deadline = executionDeadline(
    'idleOnly',
    () => idle.abort(),
    { idleMinutes: duration },
    undefined,
    undefined,
    () => activity.busy(),
  )
  activity.progress = deadline.progress
  try {
    if (!cwd) throw new Error('项目不存在')
    const signal = AbortSignal.any([controller.signal, idle.signal])
    const response = await execute(
      job,
      bot,
      cwd,
      signal,
      (step) => void pulse(step),
      undefined,
      undefined,
      bot ? deadline.progress : activity,
    )
    const failure = duration === timeoutDefaults.teamIdleMinutes ? 'assistantIdle' : 'configuredIdle'
    const result = idle.signal.aborted
      ? { error: failureNotices[failure], failure, usage: response.usage }
      : response
    if (!controller.signal.aborted) await call('finish', { ...address, result })
  } finally {
    deadline.stop()
    clearInterval(timer)
    if (bot) rmSync(cwd, { recursive: true, force: true })
  }
}
function joinTmp() {
  return resolve(tmpdir(), 'egri-bot-')
}
console.log(
  bot ? '咨询执行端' : '开发执行端',
  host,
  agents,
  projects.map((p) => p.name),
)
while (true) {
  try {
    const { job } = (await call('claim', { host, agents, projects, models })) as { job?: Job }
    if (job) await run(job)
    else await sleep(1200)
  } catch (err) {
    console.warn(err instanceof Error ? err.message : '连接失败')
    await sleep(4000)
  }
}
