import { gatewaySettings } from './integration-plugins.ts'
import { databasePath, nativeHome } from './identity.ts'
import { brand } from '../shared.ts'
// One loopback workbench. Access to the Mac and its CLIs stays with the owner.
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { delimiter, isAbsolute, join, sep } from 'node:path'
import { homedir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { execFile, execFileSync } from 'node:child_process'
import { parseEnv } from 'node:util'
import { appFor } from './app.ts'
import { adminKey, teamModel } from './startup.ts'
import { blockers, stopControl } from './release.ts'
import { Directory } from './devices/directory.ts'
import { listenDevices } from './devices/bridge.ts'
import { serveDeviceHost } from './devices/host.ts'
import { Hub } from './hub.ts'
import { AssistantRetrieval } from './assistant-retrieval.ts'
import { Store, secret } from './store.ts'
import { selectCodex } from './local-codex.ts'
import { Runtime } from './runtime/manager.ts'
import { localProjects } from './runtime/projects.ts'
import { assistantModels } from './assistant-models.ts'
import { ProcessPool } from './runtime/process-pool.ts'
import { personalAssistant } from './assistant.ts'
import { validBotModel } from './model-id.ts'
import type { NativeAgent } from './runtime/protocol.ts'

const env = process.env
const port = Number(env.EGRI_NATIVE_PORT ?? 43277)
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('EGRI_NATIVE_PORT 端口无效')
const root = realpathSync(process.cwd())
const devicePort = Number(
  env.EGRI_DEVICE_PORT ??
    (process.platform === 'linux' && existsSync(join(root, 'release.json')) ? 43279 : 0),
)
if (!Number.isInteger(devicePort) || devicePort < 0 || devicePort > 65535 || devicePort === port)
  throw Error('EGRI_DEVICE_PORT 端口无效或与 EGRI_NATIVE_PORT 冲突')
if (!existsSync(join(root, 'dist/index.html'))) throw Error('请先运行 npm run build')
const state = nativeHome(env)
mkdirSync(state, { mode: 0o700, recursive: true })
const home = realpathSync(state)
if (home === root || root.startsWith(home + sep) || home.startsWith(root + sep))
  throw Error('工作台与运行数据目录需相互独立')
// macOS limits a Unix socket address to 104 bytes, including the resolved parent path.
if (process.platform === 'darwin' && Buffer.byteLength(join(home, 'device.sock')) > 104)
  throw Error('设备套接字路径过长，请缩短 EGRI_NATIVE_HOME 的实际路径')
const projects = process.argv.slice(2)
const restoreProjects = !projects.length
if (restoreProjects) {
  const playground = home + '-playground'
  mkdirSync(playground, { mode: 0o700, recursive: true })
  if (!existsSync(join(playground, '.git'))) execFileSync('git', ['init', '-q', playground])
  projects.push(playground)
}
const file = join(home, '.env')
if (!existsSync(file) && existsSync(databasePath(home)))
  throw Error('已有数据库，缺少 .env，请先恢复原配置')
if (!existsSync(file)) writeFileSync(file, 'ADMIN_KEY=' + secret() + '\n', { flag: 'wx', mode: 0o600 })
const settings = parseEnv(readFileSync(file, 'utf8'))
const { privateGatewayModel, gatewayUsage } = gatewaySettings(settings)
if (privateGatewayModel && (!validBotModel(privateGatewayModel) || privateGatewayModel.length > 116))
  throw Error('请检查 EGRI_PRIVATE_GATEWAY_MODEL')
const ADMIN_KEY = adminKey(settings.ADMIN_KEY, file)
const { BOT_WORKER_KEY } = settings
if (BOT_WORKER_KEY && (BOT_WORKER_KEY.length < 32 || BOT_WORKER_KEY === ADMIN_KEY))
  throw Error('请设置独立的咨询执行端密钥，至少 32 位')
const path = process.env.PATH ?? ''
const codex = selectCodex(path, env.EGRI_CODEX_BIN)
const files: Partial<Record<NativeAgent, string>> = { codex: codex.version ? codex.file : undefined }
for (const agent of ['claude', 'opencode'] as const) {
  for (const dir of path.split(delimiter).filter(isAbsolute)) {
    const bin = join(dir, agent)
    try {
      accessSync(bin, constants.X_OK)
      if (statSync(bin).isFile()) {
        files[agent] = bin
        break
      }
    } catch {
      /* Not on this path. */
    }
  }
}
// Acquire the lock before recovering interrupted turns. SQLite releases it on process exit.
const lock = new DatabaseSync(join(home, 'runtime.lock'))
try {
  lock.exec('BEGIN EXCLUSIVE')
} catch {
  throw Error('本机运行目录已被占用或无法加锁，请检查 EGRI_NATIVE_HOME')
}
const store = new Store(databasePath(home), ADMIN_KEY)
const workspace = localProjects(
  store,
  root,
  home,
  projects,
  restoreProjects,
  undefined,
  env.EGRI_NATIVE_PROJECT_INPUT === '1',
)
const runtime = new Runtime(store, {
  pluginDir: join(home, 'agents'),
  playground: restoreProjects ? workspace.roots[0] : undefined,
  privateGatewayModel,
  gatewayUsage,
  ...workspace,
  files,
})
const hub = new Hub(store, false, teamModel(settings))
const claude = files.claude
if (claude) {
  hub.retrieval = new AssistantRetrieval()
  hub.personal = personalAssistant
  if (process.env.EGRI_CLI_REUSE !== '0')
    hub.assistantPool = new ProcessPool(() => store.timeouts.warmMinutes * 60000)
  hub.groupSkillHome = homedir()
  hub.personalRoots = workspace.roots
  hub.personalMemory = true
  hub.personalModels = () => assistantModels(claude, true)
}
const directory = devicePort ? new Directory(home) : undefined
const bridge = directory ? await listenDevices(directory, devicePort) : undefined
const app = appFor(hub, {
  devices: directory ? { directory, port: devicePort } : undefined,
  secure: false,
  runtime,
  bot: BOT_WORKER_KEY,
  // Only opt-in legacy credentials from this workbench, never from the shell.
  connections: { directory: home, env: settings.EGRI_CONNECT === '1' ? settings : undefined },
})
if (bridge) app.addHook('onClose', () => bridge.close())
if (process.platform === 'darwin') {
  const closeDeviceHost = await serveDeviceHost(home, store, runtime)
  app.addHook('onClose', closeDeviceHost)
}
await app.listen({ host: '127.0.0.1', port })
if (process.platform === 'darwin' && env.EGRI_OPEN_BROWSER === '1') {
  execFile('/usr/bin/open', ['http://127.0.0.1:' + port], (error) => {
    if (error) console.warn('Open the workspace URL below in your browser.')
  })
}
setInterval(() => hub.tick(), 4000).unref()
setInterval(() => store.cleanup(), 3600000).unref()
console.log(brand.name + ' 原生工作台  http://127.0.0.1:' + port + '\n登录使用 ' + file + ' 中的 ADMIN_KEY')
console.log(
  '可用 CLI',
  Object.keys(files)
    .filter((k) => files[k as NativeAgent])
    .join('、') || '未找到',
)
let stopping = false
async function close() {
  if (stopping) return
  stopping = true
  const closing = app.close()
  app.server.closeAllConnections()
  await closing
  store.db.close()
  lock.close()
}
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => void close())
if (process.platform === 'linux' && existsSync(join(root, 'release.json'))) {
  stopControl(
    home,
    app.server,
    () =>
      stopping ||
      hub.publishingBlocked() ||
      runtime.publishingBlocked() ||
      Object.keys(blockers(store.db)).length > 0,
    close,
    async () => {
      await Promise.all([runtime.drainIdleProcesses(), hub.assistantPool?.drainIdle()])
    },
  )
}
