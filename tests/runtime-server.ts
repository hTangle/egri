import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
export async function withRuntime(
  home: string,
  port: string,
  directories: string[],
  work: (token: string) => Promise<void>,
) {
  const child = spawn(process.execPath, ['server/native.ts', ...directories], {
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, EGRI_NATIVE_HOME: home, EGRI_NATIVE_PORT: port },
  })
  const closed = once(child, 'close')
  try {
    let ready = false
    child.stdout.on('data', (b) => {
      if (b.toString().includes('原生工作台  http://')) ready = true
    })
    for (let n = 0; n < 200 && !ready && child.exitCode === null; n++) await sleep(100)
    if (!ready) throw Error('本机服务启动失败，请检查端口')
    const token = parseEnv(readFileSync(join(home, '.env'), 'utf8')).ADMIN_KEY
    if (!token) throw Error('测试服务未生成本地密钥')
    await work(token)
  } finally {
    child.kill('SIGTERM')
    const [code] = await closed
    if (code !== 0) throw Error('直连服务退出异常')
  }
}
