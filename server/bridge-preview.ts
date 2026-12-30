import { SessionBridge } from './bridge.ts'
import type { Transport } from './bridge.ts'
import { Problem, ensure } from './hub.ts'
import type { Hub } from './hub.ts'
import { key } from './store.ts'
import type { Change, RemoteAgent } from '../shared.ts'
import { brand, fallback } from '../shared.ts'

// In-memory implementation of the REST shapes used by the demo. No shell, real files or network.
export function previewBridge(hub: Hub, changes: Change[]) {
  const machines = [
    {
      id: 'dev',
      active: true,
      metadata: {
        host: 'dev-server',
        platform: 'linux',
        workspaceRoots: ['/srv/web-console', '/srv/api-service'],
      },
    },
    {
      id: 'studio',
      active: true,
      metadata: { host: 'studio-mac', platform: 'darwin', workspaceRoots: ['/Users/demo/docs'] },
    },
  ]
  function make(id: string, name: string, agent: RemoteAgent, directory: string, machineId: string) {
    return {
      id,
      active: true,
      thinking: false,
      updatedAt: Date.now(),
      metadata: { flavor: agent, name, path: directory, machineId, lifecycleState: 'running' },
      model: agent === 'claude' ? 'sonnet' : 'gpt-5.4',
      modelReasoningEffort: agent === 'codex' ? 'high' : null,
      permissionMode: 'default',
      agentState: {
        controlledByUser: false,
        requests: {} as Record<string, { tool: string; arguments: unknown }>,
      },
      todos: [] as { content: string; status: string }[],
      rows: [] as {
        id: string
        seq: number
        localId?: string
        createdAt: number
        invokedAt: number
        content: unknown
      }[],
    }
  }
  type Sample = ReturnType<typeof make>
  function add(s: Sample, role: string, text: string, localId?: string) {
    const content =
      role === 'user' ? { type: 'text', text } : { type: 'codex', data: { type: 'message', message: text } }
    const time = (s.updatedAt = Date.now())
    s.rows.push({
      id: key(),
      seq: s.rows.length + 1,
      localId,
      createdAt: time,
      invokedAt: time,
      content: { role, content },
    })
  }
  const first = make('web-console', '完善登录校验与单元测试', 'codex', '/srv/web-console', 'dev')
  const second = make('docs', '整理接入指南', 'claude', '/Users/demo/docs', 'studio')
  add(first, 'user', '帮我检查登录表单的密码规则，补齐边界测试，再跑一下相关用例。', 'egri-feishu-demo')
  add(
    first,
    'agent',
    '已更新 `validation.ts`，密码现在至少需要 8 位，且同时包含字母和数字。\n\n我补了纯字母、纯数字和长度刚好为 8 位的测试。接下来需要运行 `validation.test.ts` 验证这几种情况。',
  )
  first.agentState.requests['test-login'] = {
    tool: 'Bash',
    arguments: { command: 'npm test -- validation.test.ts', cwd: first.metadata.path },
  }
  first.todos = [
    { content: '更新密码校验', status: 'completed' },
    { content: '补齐边界用例', status: 'completed' },
    { content: '运行测试', status: 'in_progress' },
  ]
  first.rows.push({
    id: key(),
    seq: 3,
    createdAt: Date.now(),
    invokedAt: Date.now(),
    content: {
      role: 'agent',
      content: {
        type: 'codex',
        data: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 3268, output_tokens: 451 },
            model_context_window: 128000,
          },
        },
      },
    },
  })
  add(second, 'user', '整理一下平台配置步骤。')
  add(second, 'agent', '接入流程已整理为账号绑定、私聊同步和群聊规则三个部分。')
  second.updatedAt -= 67 * 60000
  const sessions = [first, second]
  const api: Transport = async (path, raw) => {
    const url = new URL('/' + path, 'http://demo')
    const [type, id, op, req, decision] = url.pathname.slice(1).split('/')
    const body = raw as Record<string, string>
    if (type === 'machines') {
      if (!id) return { machines }
      if (op === 'claude-models')
        return {
          availableModels: fallback.claude.map(({ id, efforts }) => ({ value: id, effortLevels: efforts })),
        }
      if (op === 'codex-models')
        return {
          models: fallback.codex.map(({ id, efforts }) => ({
            id,
            isDefault: id === 'gpt-5.4',
            supportedReasoningEfforts: efforts,
          })),
        }
      if (op === 'agent-availability')
        return { agents: ['codex', 'claude'].map((agent) => ({ agent, available: true })) }
      if (op === 'spawn') {
        const s = make(
          key(),
          body.directory.split('/').at(-1)!,
          body.agent as RemoteAgent,
          body.directory + (body.sessionType === 'worktree' ? '-worktree' : ''),
          id,
        )
        Object.assign(s, body)
        sessions.unshift(s)
        return { sessionId: s.id }
      }
    }
    if (!id) return { sessions }
    const s = sessions.find((s) => s.id === id)
    ensure(s, '会话不存在', 404)
    if (!op) return { session: s }
    if (op === 'messages') {
      if (!raw) {
        const after = Number(url.searchParams.get('afterSeq'))
        return {
          messages: s.rows.filter((r) => r.seq > after).slice(-Number(url.searchParams.get('limit'))),
          page: { epoch: 0 },
        }
      }
      ensure(!body.scheduledAt, '演示环境暂不执行定时消息')
      add(s, 'user', body.text, body.localId)
      s.thinking = true
      setTimeout(() => {
        if (s.thinking)
          add(s, 'agent', '已收到「' + body.text.slice(0, 60) + '」。这是 模拟会话，未运行真实命令。')
        s.thinking = false
      }, 1600)
    } else if (op === 'permissions') {
      delete s.agentState.requests[req]
      s.todos.at(-1)!.status = decision === 'approve' ? 'completed' : 'pending'
      add(
        s,
        'agent',
        decision === 'approve' ? '演示测试通过，3 个用例均符合预期。' : '已拒绝执行测试，保留当前改动。',
      )
    } else if (op === 'directory' || op === 'file') {
      const p = url.searchParams.get('path')!
      const files: Record<string, string> = {
        'README.md': '# ' + s.metadata.name + '\n\n' + brand.name + ' 演示项目。',
        ...Object.fromEntries(
          changes.map((c) => [
            c.path,
            c.patch
              .split('\n')
              .filter((l) => l.startsWith('+') || l.startsWith(' '))
              .map((l) => l.slice(1))
              .join('\n'),
          ]),
        ),
      }
      if (op === 'file') return { content: Buffer.from(files[p] ?? '').toString('base64') }
      const base = p === '.' ? '' : p + '/'
      const entries = [
        ...new Set(
          Object.keys(files)
            .filter((f) => f.startsWith(base))
            .map((f) => f.slice(base.length).split('/')[0]),
        ),
      ].map((name) => ({ name, type: Object.hasOwn(files, base + name) ? 'file' : 'directory' }))
      return { entries }
    } else if (op === 'git-status')
      return { stdout: '# branch.head main\n' + changes.map((c) => ' M ' + c.path).join('\n') }
    else if (op === 'git-diff-file')
      return { stdout: changes.find((c) => c.path === url.searchParams.get('path'))?.patch ?? '' }
    else if (op === 'git-diff-numstat')
      return {
        stdout:
          url.searchParams.get('staged') === 'true'
            ? ''
            : changes.map((c) => [c.added, c.removed, c.path].join('\t')).join('\n'),
      }
    else if (op === 'codex-models')
      return {
        models: ['gpt-5.4', 'gpt-5.5', 'gpt-5.4-mini'].map((id) => ({
          id,
          supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
        })),
      }
    else if (op === 'abort') s.thinking = false
    else if (op === 'archive') {
      s.thinking = false
      s.active = false
      s.metadata.lifecycleState = 'archived'
    } else if (op === 'resume') {
      s.active = true
      s.metadata.lifecycleState = 'running'
    } else if (op === 'switch') s.agentState.controlledByUser = false
    else if (op === 'fork') {
      const copy = structuredClone(s)
      copy.id = key()
      copy.metadata.name += ' · 分支'
      sessions.unshift(copy)
      return { sessionId: copy.id }
    } else if (op === 'permission-mode') s.permissionMode = body.mode
    else if (op === 'collaboration-mode') Object.assign(s, { collaborationMode: body.mode })
    else if (['model', 'effort', 'model-reasoning-effort', 'service-tier'].includes(op))
      Object.assign(s, body)
    else throw new Problem('该功能需要真实远程服务')
    return { ok: true }
  }
  hub.bridge.set('admin', new SessionBridge(hub, 'admin', { url: 'demo', web: '', token: '' }, api))
}
