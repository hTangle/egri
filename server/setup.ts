import { writeFileSync, existsSync, realpathSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { secret } from './store.ts'
const paths = process.argv.slice(2)
const projects = paths.map((path) => realpathSync(path))
if (
  projects.some(
    (p) =>
      !statSync(p).isDirectory() ||
      /[,"\n\r]/.test(p) ||
      p === '/' ||
      p === process.cwd() ||
      process.cwd().startsWith(p + '/'),
  ) ||
  new Set(projects.map((p) => basename(p))).size !== projects.length
)
  throw new Error('请选择独立的项目目录，目录名不能重复或包含逗号和双引号，不要将工作台本身加入项目')
const dev = secret(),
  bot = secret()
const files = {
  '.env': `ADMIN_KEY=${secret()}
DEV_WORKER_KEY=${dev}
BOT_WORKER_KEY=${bot}
HOST=127.0.0.1
PORT=3000
SECURE_COOKIE=true
DATA_DIR=./data

# Optional connectors
FEISHU_APP_ID=
FEISHU_APP_SECRET=

# OpenAI-compatible chat completions
MODEL_URL=
MODEL_NAME=
MODEL_KEY=
`,
  '.worker.env': `EGRI_URL=http://127.0.0.1:3000
DEV_WORKER_KEY=${dev}
PROJECTS="${projects.join(',')}"
`,
  '.bot.env': `EGRI_URL=http://127.0.0.1:3000
BOT_WORKER_KEY=${bot}
`,
}
if (Object.keys(files).some((f) => existsSync(f))) throw new Error('已有配置文件，不会覆盖，请直接编辑配置')
for (const [path, body] of Object.entries(files)) writeFileSync(path, body, { mode: 0o600, flag: 'wx' })
console.log('已生成 .env、.worker.env 和 .bot.env。工作台登录用 ADMIN_KEY。')
