import { execFile } from 'node:child_process'
import { ensure, Problem } from '../hub.ts'
import { agentEnv } from './execute.ts'
import { obj } from './protocol.ts'
import type { Target } from './history/types.ts'

// The local CLI owns transport and authentication. No listening HTTP port or shared daemon.
export async function openCodeApi(target: Target, path: string, body?: object) {
  const cwd = target.directory
  const args = body
    ? ['POST', path, '--data', JSON.stringify(body)]
    : ['GET', path + '?location.directory=' + encodeURIComponent(cwd)]
  try {
    const text = await new Promise<string>((resolve, reject) => {
      const child = execFile(
        target.file,
        ['api', ...args, '--standalone'],
        {
          cwd,
          env: { ...agentEnv(process.env), PWD: cwd },
          timeout: 20000,
          maxBuffer: 8 * 1024 * 1024,
          encoding: 'utf8',
        },
        (err, out) => (err ? reject(err) : resolve(out)),
      )
      child.stdin?.end()
    })
    const response = obj(JSON.parse(text))
    if (!body) ensure(obj(response.location).directory === cwd, 'OpenCode 工作目录不匹配', 409)
    return response.data
  } catch {
    throw new Problem('OpenCode 未确认本次操作，请检查当前版本是否支持 v2 本地 API。', 409)
  }
}

export const openCodeBoundary = /^msg_[a-zA-Z0-9_-]{1,140}$/
export async function forkBefore(target: Target, source: string, point: string, guard: () => void) {
  ensure(/^ses_[a-zA-Z0-9_-]{1,140}$/.test(source) && openCodeBoundary.test(point), '不支持该分叉位置', 409)
  guard()
  const copy = obj(await openCodeApi(target, '/api/session/' + source + '/fork', { before: point }))
  guard()
  const id = copy.id
  ensure(
    typeof id === 'string' &&
      id !== source &&
      /^ses_[a-zA-Z0-9_-]{1,140}$/.test(id) &&
      obj(copy.location).directory === target.directory,
    '未确认当前项目下的新分叉',
    409,
  )
  return id
}
