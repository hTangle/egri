import { codexTiming, openCodeTiming, supportsOpenCodeTiming } from './native-timeouts.ts'
import { todoEnvironment } from './native-options.ts'
import { shellProbe } from './native-work.ts'
import { openPiGuard, type PiGuard } from './pi/bridge.ts'
import { commandResult } from './history/opencode.ts'
import { reviewProcess } from './review-process.ts'
import { isolatedReview } from './review.ts'
import { ProcessLease, ProcessPool } from './process-pool.ts'
import { privateClaudeEnv } from '../assistant-skills.ts'
import { claude } from './claude.ts'
import { watchCompaction } from './compact-watch.ts'
import { codex } from './codex.ts'
import { appendCodexChunk } from './codex-echo.ts'
import { opencode } from './opencode.ts'
import { acp } from './acp.ts'
import { isAcpPlugin } from '../../shared.ts'
import { privateOpenCodeEnv } from './private-opencode.ts'
import { openCodeImages } from './opencode-images.ts'
import { cliQuestion } from './title.ts'
import type { Factory, NativeAgent, Output, Prompt } from './protocol.ts'

const adapters: Record<NativeAgent, Factory> = { claude, codex, opencode }

// Preserve provider configuration while excluding Egri credentials and service flags.
export function agentEnv(source: NodeJS.ProcessEnv, plugin = false) {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(source)) {
    if (
      /^(HOME|USER|LOGNAME|SHELL|PATH|LANG|TMPDIR|TZ|HTTPS?_PROXY|NO_PROXY|SSL_CERT_FILE|NODE_EXTRA_CA_CERTS)$/.test(
        key,
      ) ||
      /^(LC_|XDG_)/.test(key) ||
      (!plugin &&
        /^(OPENAI_|CODEX_|CLAUDE_|ANTHROPIC_|OPENCODE_|OPENROUTER_|GOOGLE_GENERATIVE_AI_)/.test(key))
    )
      env[key] = value
  }
  return env
}

export type Execute = (
  file: string,
  prompt: Prompt,
  out: Output,
  signal: AbortSignal,
) => Promise<string | undefined>

export const execute: Execute = (file, prompt, out, signal) => runCli(file, prompt, out, signal)
export function pooled(pool: ProcessPool, key: string, eligible: () => boolean): Execute {
  return (file, prompt, out, signal) => runCli(file, prompt, out, signal, { pool, key, eligible })
}
async function runCli(
  file: string,
  prompt: Prompt,
  out: Output,
  signal: AbortSignal,
  reuse?: { pool: ProcessPool; key: string; eligible: () => boolean },
): Promise<string | undefined> {
  if (signal.aborted) return '任务已中断'
  if (isAcpPlugin(prompt.agent)) {
    if (
      !prompt.plugin ||
      prompt.privateTask ||
      prompt.deviceTask ||
      prompt.schedule ||
      prompt.mcp ||
      prompt.permission !== 'default'
    )
      return '插件仅限网页本人会话，不能使用此执行方式'
    if (prompt.plugin.profile !== 'pi') return invokeCli(file, prompt, out, signal)
    const guard = openPiGuard()
    try {
      return await invokeCli(file, prompt, out, signal, undefined, guard)
    } finally {
      const usage = guard.usage()
      guard.close()
      if (usage) {
        out.pluginStatus?.({ metered: true })
        out.finalUsage?.(usage)
      }
    }
  }
  if (prompt.plugin) return '插件与执行端不匹配'
  if (
    prompt.permission === 'read-only' &&
    (prompt.agent !== 'codex' || prompt.reviewMrs || prompt.reviewWork)
  )
    return isolatedReview(invokeCli, file, prompt, out, signal)
  return invokeCli(file, prompt, out, signal, reuse)
}
async function invokeCli(
  file: string,
  prompt: Prompt,
  out: Output,
  signal: AbortSignal,
  reuse?: { pool: ProcessPool; key: string; eligible: () => boolean },
  guard?: PiGuard,
): Promise<string | undefined> {
  if (prompt.agent === 'opencode' && prompt.images?.length) {
    try {
      prompt = { ...prompt, images: await openCodeImages(prompt.images, signal) }
    } catch {
      return signal.aborted ? '任务已中断' : '图片处理失败，请分批发送给 OpenCode'
    }
    if (signal.aborted) return '任务已中断'
  }
  const shell = { ...agentEnv(process.env, !!prompt.plugin), ...guard?.env, PWD: prompt.directory }
  const projected =
    prompt.privateTask &&
    prompt.permission === 'read-only' &&
    (prompt.agent !== 'codex' || prompt.reviewMrs || prompt.reviewWork)
  let env: NodeJS.ProcessEnv =
    prompt.privateTask && prompt.agent === 'claude'
      ? await privateClaudeEnv(shell, projected || prompt.deviceTask ? prompt.model : undefined)
      : shell
  if ((prompt.privateTask || prompt.continuation) && prompt.agent === 'opencode') {
    try {
      env = await privateOpenCodeEnv(
        file,
        prompt.directory,
        shell,
        prompt.model,
        signal,
        prompt.permission === 'read-only',
        prompt.deviceTask,
        prompt.continuation,
      )
    } catch {
      return signal.aborted ? '任务已中断' : '无法核对 OpenCode 权限或模型网关，未发送任务。'
    }
  }
  const base = env
  if (prompt.enableTodoTools) env = await todoEnvironment(file, prompt, base, signal)
  if (prompt.agent === 'opencode' && prompt.nativeTiming?.opencodeMcpMinutes) {
    const next = openCodeTiming(prompt, env, env !== base)
    if (next !== env && (await supportsOpenCodeTiming(file, env, signal))) env = next
  }
  const extraArgs = prompt.agent === 'codex' ? await codexTiming(prompt, env) : []
  if (
    reuse &&
    (prompt.manualCompact || prompt.mcp || prompt.images?.length || prompt.text.trimStart().startsWith('/'))
  ) {
    await reuse.pool.drop(reuse.key)
    reuse = undefined
  }
  const lease = reuse ? await reuse.pool.take(reuse.key, file, prompt, env) : new ProcessLease()
  try {
    await lease.prepare(prompt)
    if (signal.aborted) {
      await lease.stop()
      return '任务已中断'
    }
    if (lease.bridge) prompt = { ...prompt, mcp: lease.bridge.config }
    return await new Promise<string | undefined>((resolve, reject) => {
      let ended = false,
        cancelling: NodeJS.Timeout | undefined
      const input = { ...prompt, text: cliQuestion(prompt) }
      let unwatch: (() => void) | undefined
      const reading = new AbortController()
      const factory: Factory = isAcpPlugin(prompt.agent)
        ? (p, ch) => acp(p, ch, prompt.plugin!, guard)
        : adapters[prompt.agent]
      let checkChild: ReturnType<typeof shellProbe>
      const adapter = factory(input, {
        ...out,
        native(id) {
          if (child.pid && !prompt.plugin) checkChild = shellProbe(child.pid)
          out.native(id)
        },
        openCodeData: env.XDG_DATA_HOME,
        write,
        done,
        commandResult:
          prompt.privateTask || prompt.plugin
            ? undefined
            : (id, since) => {
                void commandResult({ ...prompt, file }, id, since, reading.signal)
                  .then((answer) => {
                    if (ended || signal.aborted) return
                    out.finish('command-result', answer)
                    done()
                  })
                  .catch(() => done('OpenCode 已接收命令，未能核实本轮结果。请核对原生历史，未自动重发。'))
              },
        watchCompact(id, receive) {
          if (prompt.agent === 'claude' && prompt.gatewayUsage && !ended)
            unwatch ??= watchCompaction(prompt.gatewayUsage, id, receive)
        },
      })
      const args = [...adapter.args, ...extraArgs]
      const cmd = projected ? reviewProcess(file, args, prompt, env) : { file, args, env }
      const child = lease.child ?? lease.launch(cmd.file, cmd.args, prompt.directory, cmd.env)
      if (child.pid) out.processStarted?.(child.pid)
      if (!prompt.plugin)
        out.verifyWork?.(() => {
          if (ended || child.exitCode !== null || child.signalCode !== null) return false
          adapter.checkJobs?.()
          return checkChild?.()
        })
      function write(body: object) {
        if (!ended && child.stdin.writable) child.stdin.write(JSON.stringify(body) + '\n')
      }
      function done(error?: string) {
        if (ended) return
        ended = true
        out.verifyWork?.(undefined)
        adapter.dispose?.()
        reading.abort()
        unwatch?.()
        clearTimeout(cancelling)
        signal.removeEventListener('abort', abort)
        child.off('error', failed)
        child.off('close', closed)
        child.stdin.off('error', failed)
        child.stdout.off('error', failed)
        child.stdout.off('data', data)
        try {
          const warm =
            !error && reuse && !signal.aborted && !buffer && reuse.eligible() && adapter.reusable?.()
          out.close()
          if (warm && reuse && reuse.pool.put(reuse.key, lease, warm)) return resolve(undefined)
          lease.stop(!!error).then(() => resolve(error), reject)
        } catch (e) {
          reject(e)
        }
      }
      function abort() {
        if (ended) return
        if (adapter.interrupt() === 'await-prompt') {
          // Closing ACP stdin immediately can leave the native session marked busy.
          cancelling = setTimeout(() => done('任务已中断'), 1500)
        } else done('任务已中断')
      }
      signal.addEventListener('abort', abort, { once: true })
      const failed = () => done('无法读写原生 CLI，请检查安装、执行权限和连接')
      const closed = () => {
        if (!ended && !signal.aborted) out.processExited?.()
        done('原生 CLI 提前退出，请检查登录状态、配置及版本')
      }
      child.on('error', failed)
      child.on('close', closed)
      child.stdin.on('error', failed)
      child.stdout.on('error', failed)
      let buffer = ''
      function data(chunk: string) {
        if (ended) return
        const parts = chunk.split('\n')
        for (const [index, part] of parts.entries()) {
          if (ended) return
          buffer = prompt.agent === 'codex' ? appendCodexChunk(buffer, part) : buffer + part
          if (buffer.length > 8 * 1024 * 1024) return done('CLI 单条事件过大')
          if (index === parts.length - 1) break
          const line = buffer
          buffer = ''
          if (!line.trim()) continue
          try {
            adapter.receive(JSON.parse(line))
          } catch {
            return done('原生 CLI 事件格式不兼容')
          }
        }
      }
      child.stdout.on('data', data)
      function start() {
        if (ended) return
        try {
          adapter.start(lease.warm)
        } catch {
          failed()
        }
      }
      if (lease.warm) start()
      else child.once('spawn', start)
    })
  } catch (error) {
    await lease.stop(true)
    throw error
  }
}
