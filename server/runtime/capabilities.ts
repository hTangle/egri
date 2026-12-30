import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { nativePermissions } from '../../shared.ts'
import type { Target } from './history/types.ts'
const run = promisify(execFile)
export async function capabilities({ file, agent }: Target, steering?: string, acp?: boolean) {
  // Neither probe creates a session or invokes a model.
  const query = async (arg: string) =>
    run(file, [arg], { timeout: 4000, maxBuffer: 128 * 1024 })
      .then((r) => r.stdout)
      .catch(() => '')
  const [v, help] = await Promise.all([query('--version'), query('--help')])
  const version = v.match(/\d+\.\d+\.\d+(?:-[\w.-]+)?/)?.[0]
  const claude = agent === 'claude',
    codex = agent === 'codex'
  const protocol = claude ? 'stream-json' : codex ? 'app-server' : 'acp'
  const cli = help.includes(protocol)
  const unknown = '未确认，需检查 CLI 版本'
  const rows = {
    原生协议: cli ? protocol : unknown,
    模型: help.includes('--model') ? '可选 · 以模型列表为准' : unknown,
    思考强度: claude
      ? help.includes('--effort')
        ? '按模型选择'
        : unknown
      : codex
        ? '按模型目录声明'
        : '当前未开放',
    权限与计划: cli ? Object.values(nativePermissions[agent]!).join(' / ') : unknown,
    提问: cli
      ? claude
        ? 'AskUserQuestion'
        : codex
          ? 'requestUserInput'
          : 'ACP 表单 · 依赖服务端支持'
      : unknown,
    轮内追加:
      steering === 'ready'
        ? '本轮可用'
        : steering === 'tool'
          ? '等待工具边界'
          : agent === 'opencode' && acp === false
            ? '本机 ACP 未声明支持'
            : agent === 'opencode' && acp
              ? 'ACP 已声明，等待可追加阶段'
              : '仅在运行中收到可追加信号时可用',
    压缩: claude && cli ? '原生自动压缩 · 可单独选择手动压缩模型' : '无独立压缩模型',
    Skills: claude
      ? 'Claude Code 技能清单与 /命令'
      : codex
        ? '$技能名 · 原生技能输入'
        : '本机技能与 ACP 命令',
    MCP: '按当前项目读取，工具权限由 CLI 核对。个人助手禁用',
    命令: claude
      ? '/compact · /plan 及已启用命令'
      : codex
        ? '/prompts: 用户模板预览'
        : 'OpenCode v2 与会话声明',
  }
  return { version, rows }
}
