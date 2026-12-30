import { createHash } from 'node:crypto'
import {
  accessSync,
  constants,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'
import { pluginPermission, isAcpPlugin, type AcpAgent, type PluginInfo } from '../../shared.ts'
import { ensure } from '../hub.ts'
import { validBotModel } from '../model-id.ts'

export const pluginId = z.custom<AcpAgent>(isAcpPlugin)
const literal = z
  .string()
  .max(512)
  .refine((s) => !/[\x00-\x1f]/.test(s))
const manifest = z.strictObject({
  protocol: z.literal('acp'),
  profile: z.literal('pi').optional(),
  name: z
    .string()
    .trim()
    .min(1)
    .max(48)
    .regex(/^[\p{L}\p{N}_. +()-]+$/u),
  command: literal.refine(isAbsolute),
  args: z.array(literal).max(32).default([]),
  models: z.array(z.string().max(124).refine(validBotModel)).max(256).default([]),
  enabled: z.boolean().default(true),
})

function trusted(path: string, directory = false) {
  const stat = lstatSync(path)
  if (stat.mode & 0o022 || stat.uid !== process.getuid?.()) throw Error('untrusted owner or mode')
  if (directory ? !stat.isDirectory() : !stat.isFile() || stat.size > 32768) throw Error('invalid manifest')
}

// Recognize the installed npm entry, never infer a safety policy from a UI label.
function piEntry(file: string) {
  if (!file.endsWith('/pi-acp/dist/index.js')) return false
  const root = dirname(dirname(file))
  const path = join(root, 'package.json')
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.size > 65536) throw Error('invalid Pi package')
  const pkg = JSON.parse(readFileSync(path, 'utf8'))
  if (pkg.name !== 'pi-acp' || resolve(root, pkg.bin?.['pi-acp']) !== file) throw Error('invalid Pi entry')
  return true
}

// Read only the operator's fixed directory. The project, HTTP body and model
// output can never supply an executable, environment, argv or config path.
function read(dir: string, id: AcpAgent) {
  trusted(dir, true)
  const path = join(dir, id.slice(4) + '.json')
  trusted(path)
  const config = manifest.parse(JSON.parse(readFileSync(path, 'utf8')))
  if (!config.enabled) return
  const file = realpathSync(config.command)
  const stat = statSync(file)
  if (!stat.isFile() || stat.mode & 0o022 || ![0, process.getuid?.()].includes(stat.uid))
    throw Error('untrusted executable')
  accessSync(file, constants.X_OK)
  const profile = config.profile ?? (piEntry(file) ? 'pi' : undefined)
  const revision = createHash('sha256')
    .update(JSON.stringify([id, file, config.args, config.command, ...(profile ? [profile] : [])]))
    .digest('hex')
  const info: PluginInfo = { name: config.name, revision, ...(profile ? { profile } : {}) }
  return { file, args: config.args, models: [...new Set(config.models)], info }
}

export function pluginCapabilities(info: PluginInfo) {
  const c = info.capabilities
  const declared = (value?: boolean) => (!c ? '等待首次连接' : value ? '支持' : '未声明')
  return {
    version: c?.version,
    rows: {
      原生协议: c ? 'ACP v1 · 已验证' : 'ACP v1 · 待连接',
      权限: pluginPermission(info),
      审批记录: c?.approval ? '已收到过单次审批请求' : '尚未收到单次审批请求',
      工具策略:
        info.profile === 'pi'
          ? '写入、编辑和所有 Shell 命令均需单次确认，拒绝即停止本轮'
          : '仅转发插件主动提交的请求，无法保证拦截写操作',
      模型选择: declared(c?.model),
      会话恢复: declared(c?.loadSession),
      图片: declared(c?.image),
      中断: c?.cancelled ? '已收到过原生取消确认' : '发送取消请求，超时结束本轮进程',
      Token: c?.metered ? '已收到本会话用量' : '未收到用量，不估算',
    },
  }
}
export function listPlugins(dir?: string) {
  const plugins: Partial<Record<AcpAgent, PluginInfo>> = {}
  const issues: string[] = []
  if (!dir) return { plugins, issues }
  try {
    trusted(dir, true)
    for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith('.json')) continue
      const id = 'acp:' + name.slice(0, -5)
      if (!isAcpPlugin(id)) {
        issues.push('配置文件名无效')
        continue
      }
      try {
        const plugin = read(dir, id)
        if (plugin) plugins[id] = plugin.info
      } catch {
        issues.push(name)
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') issues.push('插件目录权限异常')
  }
  return { plugins, issues }
}

export function resolvePlugin(dir: string | undefined, id: AcpAgent, revision?: string) {
  let plugin
  try {
    if (dir && isAcpPlugin(id)) plugin = read(dir, id)
  } catch {
    // Avoid exposing local paths, arguments or malformed config in the API.
  }
  ensure(plugin, 'ACP 插件不可用，请核对本机配置和文件权限', 409)
  ensure(
    !revision || revision === plugin.info.revision,
    '插件启动配置已变更，请重新选择插件并新建会话',
    409,
  )
  return plugin
}
