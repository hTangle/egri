import { chmodSync, existsSync, lstatSync, unlinkSync, readFileSync } from 'node:fs'
import { createServer, createConnection } from 'node:net'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Server } from 'node:http'

// Both the publisher and the running server must agree. Missing tables and malformed
// rows fail closed. Counts only: no task identifiers or message bodies leave the host.
export function blockers(db: DatabaseSync, now = Date.now()) {
  const checks = {
    sessions:
      "sessions WHERE json_extract(json,'$.status') IN ('running','waiting') OR json_extract(json,'$.job') IS NOT NULL",
    agents: "runtime_sessions WHERE json_extract(json,'$.thinking') OR json_extract(json,'$.pending')>0",
    queue: 'runtime_queues',
    calls: "calls WHERE state='running'",
    approvals: 'runtime_approval_audit WHERE decided IS NULL',
    cards: "runtime_topic_cards WHERE json_extract(json,'$.result') IS NULL",
    // Older completed offers have a result but no finishedAt.
    dispatch:
      "runtime_private_tasks WHERE json_extract(json,'$.finishedAt') IS NULL AND json_extract(json,'$.result') IS NULL",
    inbox: 'feishu_inbox',
    topics: 'runtime_topic_inbox',
    outbox: 'feishu_outbox',
    schedules: `runtime_schedules WHERE json_extract(json,'$.history[0].state')='running'
      OR (json_extract(json,'$.status')='active' AND coalesce(json_extract(json,'$.next'),0)<=${now + 120000})`,
  }
  const busy: Record<string, number> = {}
  for (const [key, table] of Object.entries(checks)) {
    const n = Number(db.prepare('SELECT count(*) n FROM ' + table).get()!.n)
    if (n) busy[key] = n
  }
  return busy
}

export function childCount(pid: number) {
  const path = '/proc/' + pid + '/task/' + pid + '/children'
  return readFileSync(path, 'utf8').trim().split(/\s+/).filter(Boolean).length
}

// Only installed Linux releases listen here. A local, owner-only socket allows
// the event loop to decline shutdown if work arrived during the backup.
export function stopControl(
  home: string,
  server: Server,
  busy: () => boolean,
  stop: () => Promise<void>,
  drainIdle: () => Promise<void>,
) {
  const file = join(home, 'publish.sock')
  if (existsSync(file)) {
    if (!lstatSync(file).isSocket()) throw Error('发布控制路径被占用')
    unlinkSync(file)
  }
  let writes = 0
  server.prependListener('request', (req, res) => {
    if (req.method === 'GET' || req.method === 'HEAD') return
    writes++
    res.once('close', () => writes--)
  })
  let draining = false
  const control = createServer((socket) => {
    socket.on('error', () => socket.destroy())
    socket.setTimeout(2000, () => socket.destroy())
    socket.once('data', async (data) => {
      const command = data.toString()
      if (command !== 'stop-if-idle\n' && command !== 'drain-idle\n') return socket.destroy()
      try {
        if (draining || writes || busy()) return socket.end('busy')
        if (command === 'drain-idle\n') {
          draining = true
          socket.setTimeout(6000)
          try {
            await drainIdle()
            return socket.end(writes || busy() ? 'busy' : 'drained')
          } finally {
            draining = false
          }
        }
        // Final shutdown remains synchronous through the last in-process guard.
        if (childCount(process.pid)) return socket.end('busy')
      } catch {
        return socket.end('error')
      }
      control.close()
      socket.end('stopping')
      void stop()
    })
  })
  server.once('close', () => {
    if (control.listening) control.close()
  })
  return control.listen(file, () => chmodSync(file, 0o600))
}

export function requestStop(home: string) {
  return controlRequest(home, 'stop-if-idle', 'stopping')
}
export function requestDrain(home: string) {
  return controlRequest(home, 'drain-idle', 'drained')
}
function controlRequest(home: string, command: string, expected: string) {
  return new Promise<void>((resolve, reject) => {
    const socket = createConnection(join(home, 'publish.sock'))
    let answer = ''
    socket.setTimeout(command === 'drain-idle' ? 7000 : 4000, () => socket.destroy(Error('发布控制超时')))
    socket.on('connect', () => socket.write(command + '\n'))
    socket.on('data', (chunk) => {
      answer += chunk
    })
    socket.on('error', reject)
    socket.on('end', () =>
      answer === expected ? resolve() : reject(Error('服务未允许发布，可能有新任务或仍使用旧版发布协议')),
    )
  })
}
