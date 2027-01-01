import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile, type ChildProcess, type ExecFileOptions } from 'node:child_process'
import { promisify } from 'node:util'
import { minimumIdleMinutes } from '../timeouts.ts'
import { executionDeadline } from './execution-deadline.ts'

// Capture the caller at launch. Output events may arrive outside the request's async context.
export const toolProgress = new AsyncLocalStorage<(() => void) | undefined>()

export function watchTool(child: ChildProcess, expire: () => void, seconds = minimumIdleMinutes * 60) {
  const report = toolProgress.getStore()
  const clock = executionDeadline('idleOnly', expire, { idleMinutes: seconds / 60 })
  function advance() {
    clock.progress()
    report?.()
  }
  const control = /^(?:ping|heartbeat|keep-?alive|retrying)(?:\s|$)/i
  let lastStatus = ''
  const output = (chunk: Buffer | string) => {
    const text = chunk.toString().trim()
    if (text && !control.test(text)) advance()
  }
  const status = (chunk: Buffer | string) => {
    const line = chunk.toString().trim().slice(-512)
    if (!line || lastStatus === line || control.test(line)) return
    lastStatus = line
    advance()
  }
  child.stdout?.on('data', output)
  child.stderr?.on('data', status)
  child.once('close', () => {
    clock.stop()
    child.stdout?.off('data', output)
    child.stderr?.off('data', status)
  })
}

const run = promisify(execFile)
type Options = Omit<ExecFileOptions, 'timeout' | 'encoding'>
export function runTool(
  file: string,
  args: string[],
  options: Options & { encoding: 'buffer' },
): Promise<{ stdout: Buffer; stderr: Buffer }>
export function runTool(
  file: string,
  args: string[],
  options: Options,
): Promise<{ stdout: string; stderr: string }>
export function runTool(
  file: string,
  args: string[],
  options: ExecFileOptions,
): Promise<{ stdout: string | Buffer; stderr: string | Buffer }> {
  const result = run(file, args, options)
  watchTool(result.child, () => result.child.kill('SIGKILL'))
  return result
}
