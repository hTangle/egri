// Temporary site for tests/devices-browser.ts only. No native launcher, worker or platform connections.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Directory } from '../server/devices/directory.ts'
import { listenDevices } from '../server/devices/bridge.ts'
import { appFor } from '../server/app.ts'
import { Runtime } from '../server/runtime/manager.ts'
import { Hub } from '../server/hub.ts'
import { Store, secret } from '../server/store.ts'
if (
  !/^\/tmp\/egri-r15-[A-Za-z0-9]+$/.test(process.cwd()) ||
  process.env.HOME !== process.cwd() ||
  process.stdout.isTTY
)
  throw Error('只允许隔离验收程序启动')
const store = new Store(':memory:', secret())
const owner = store.accounts.get('admin')!
store.accounts.put({ ...owner, id: 'other', digest: secret(), role: 'admin' })
const root = join(process.cwd(), 'portal')
mkdirSync(root)
const runtime = new Runtime(store, {
  roots: [root],
  files: { claude: 'unused' },
  run: async () => {
    throw Error('禁止执行')
  },
})
const { id } = runtime.request({ op: 'spawn', id: 'local', agent: 'claude', directory: root }) as {
  id: string
}
runtime.request({ op: 'rename', id, title: '中心项目会话' })
const directory = new Directory(process.cwd())
const bridge = await listenDevices(directory, 0)
const app = appFor(new Hub(store), { runtime, devices: { directory, port: bridge.port } })
const url = await app.listen({ host: '127.0.0.1', port: 0 })
const control = JSON.stringify({
  port: bridge.port,
  web: new URL(url).port,
  owner: store.ticket('admin'),
  other: store.ticket('other'),
})
// Pass ephemeral test credentials only to the parent over its SSH pipe.
process.stdout.write(control + '\n')
process.stdin.resume()
await new Promise<void>((resolve) => process.stdin.once('end', resolve))
await bridge.close()
await app.close()
store.db.close()
