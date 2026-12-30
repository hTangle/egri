import { databasePath } from './identity.ts'
import { brand } from '../shared.ts'
import { existsSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { Hub } from './hub.ts'
import { Store, secret } from './store.ts'
import { appFor } from './app.ts'
import { preview } from './preview.ts'
import { configureBridge } from './bridge.ts'
import { adminKey, serverAddress, teamModel } from './startup.ts'
const demo = process.argv.includes('--demo')
const env = process.env
const address = serverAddress(env, demo)
const admin = demo
  ? secret()
  : adminKey(env.ADMIN_KEY, '环境变量或项目根目录 .env（首次配置可运行 npm run setup）')
const dev = demo ? undefined : env.DEV_WORKER_KEY
const bot = demo ? undefined : env.BOT_WORKER_KEY
if ([dev, bot].some((t) => t && t.length < 32) || admin === dev || admin === bot || (bot && bot === dev))
  throw new Error('请在 .env 设置互不相同的管理员和执行端密钥，至少 32 位。详见 docs/server-setup.md')
if (!existsSync('dist/index.html'))
  console.warn('未找到 dist/index.html，仅提供 API。如需网页，请在项目根目录运行 npm run build 后重启。')
const dir = resolve(env.DATA_DIR || 'data')
if (!demo) mkdirSync(dir, { recursive: true, mode: 0o700 })
const store = new Store(demo ? ':memory:' : databasePath(dir), admin)
const hub = new Hub(store, demo, demo ? undefined : teamModel(env))
if (demo) preview(hub)
else configureBridge(hub, env)
setInterval(() => {
  for (const remote of hub.bridge.values()) void remote.sync()
}, 2500).unref()
const app = appFor(hub, {
  dev,
  bot,
  secure: env.SECURE_COOKIE !== 'false',
  connections: { directory: dir, env },
})
setInterval(() => hub.tick(), 4000).unref()
setInterval(() => store.cleanup(), 3600000).unref()
await app.listen(address)
console.log(demo ? brand.name + ' 演示环境 · 不连接真实执行端或办公平台' : brand.name, app.server.address())
