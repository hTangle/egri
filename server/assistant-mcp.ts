import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'smol-toml'
import { z } from 'zod'
import type { NetworkGrant } from '../shared.ts'
import { localPreflight, publicPage } from './assistant-web.ts'
import { safeContent } from './assistant-content.ts'
import type { Security } from './assistant-security.ts'

const toolName = z.string().regex(/^[\w.-]{1,96}$/)
const scope = z.strictObject({
  search: z.boolean(),
  fetch: z.boolean(),
  servers: z
    .array(
      z.strictObject({
        id: z.string().regex(/^(claude|codex|opencode|egri):[\w.-]{1,80}$/),
        revision: z.string().regex(/^[a-f0-9]{64}$/),
        tools: z.array(toolName).min(1).max(100),
      }),
    )
    .max(16)
    .refine((list) => new Set(list.map((s) => s.id)).size === list.length),
})
export const networkSchema = z.strictObject({
  owner: scope,
  group: scope,
  scheduled: scope,
  bash: z.boolean(),
})

const strings = z.record(z.string(), z.string())
const config = z.object({
  enabled: z.boolean().optional(),
  disabled: z.boolean().optional(),
  type: z.enum(['local', 'remote', 'stdio', 'sse', 'http', 'streamable-http']).optional(),
  command: z.union([z.string().min(1), z.array(z.string()).min(1)]).optional(),
  args: z.array(z.string()).optional(),
  cwd: z.string().optional(),
  env: strings.optional(),
  environment: strings.optional(),
  env_vars: z.array(z.string()).optional(),
  url: z.url({ protocol: /^https?$/ }).optional(),
  headers: strings.optional(),
  http_headers: strings.optional(),
  env_http_headers: strings.optional(),
  bearer_token_env_var: z.string().optional(),
  enabled_tools: z.array(z.string()).optional(),
  disabled_tools: z.array(z.string()).optional(),
})
type Server = { id: string; revision: string; settings: z.infer<typeof config> }

// Enumerating user-level settings must never launch a program or inspect a project.
// Only an opaque revision and a display ID leave the host. Resolve secrets at connect time.
export function localServers(home = homedir()) {
  const result = new Map<string, Server>()
  for (const [provider, path, key] of [
    ['claude', join(process.env.CLAUDE_CONFIG_DIR || home, '.claude.json'), 'mcpServers'],
    ['codex', join(process.env.CODEX_HOME || join(home, '.codex'), 'config.toml'), 'mcp_servers'],
    [
      'opencode',
      join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode', 'opencode.json'),
      'mcp',
    ],
    ['egri', join(home, '.config', 'egri', 'mcp.json'), 'mcpServers'],
  ]) {
    try {
      const st = statSync(path)
      if (!st.isFile() || st.size > 8 * 1024 * 1024) continue
      const text = readFileSync(path, 'utf8')
      const records = (provider === 'codex' ? parse(text) : JSON.parse(text))?.[key]
      for (const [name, raw] of Object.entries(records ?? {})) {
        if (!/^[\w.-]{1,80}$/.test(name)) continue
        const item = config.safeParse(raw)
        if (!item.success) continue
        const settings = item.data
        if (settings.disabled || settings.enabled === false || !!settings.command === !!settings.url)
          continue
        const id = provider + ':' + name
        const revision = createHash('sha256')
          .update(JSON.stringify([id, settings]))
          .digest('hex')
        result.set(id, { id, revision, settings })
      }
    } catch {
      /* Missing or unreadable configuration grants no tools. */
    }
  }
  return result
}

function variable(key: string) {
  const value = process.env[key]
  if (!value) throw Error('Missing MCP variable')
  return value
}
function expand(value: string) {
  return value.replace(/\$\{(\w+)\}|\{env:(\w+)\}/g, (_, a, b) => variable(a || b))
}
function transport({ settings: s }: Server) {
  if (s.command) {
    const [command, ...args] = Array.isArray(s.command) ? s.command : [s.command, ...(s.args ?? [])]
    const env = Object.fromEntries(
      Object.entries(s.env ?? s.environment ?? {}).map(([k, v]) => [k, expand(v)]),
    )
    for (const k of s.env_vars ?? []) env[k] = variable(k)
    return new StdioClientTransport({
      command: expand(command),
      args: args.map(expand),
      cwd: s.cwd || homedir(),
      env,
      stderr: 'ignore',
    })
  }
  const url = new URL(expand(s.url!))
  const headers = new Headers()
  for (const [k, v] of Object.entries(s.headers ?? s.http_headers ?? {})) headers.set(k, expand(v))
  for (const [k, v] of Object.entries(s.env_http_headers ?? {})) headers.set(k, variable(v))
  if (s.bearer_token_env_var) headers.set('Authorization', 'Bearer ' + variable(s.bearer_token_env_var))
  const requestInit: RequestInit = { headers, redirect: 'error' }
  return s.type === 'sse'
    ? new SSEClientTransport(url, {
        requestInit,
        eventSourceInit: { fetch: (input, init) => fetch(input, { ...init, ...requestInit }) },
      })
    : new StreamableHTTPClientTransport(url, { requestInit })
}

async function connect(server: Server, signal: AbortSignal) {
  const client = new Client({ name: 'egri', version: '1' })
  try {
    signal.throwIfAborted()
    await client.connect(transport(server), { signal, timeout: 15000 })
    const tools = []
    const { enabled_tools, disabled_tools } = server.settings
    let cursor: string | undefined
    for (let i = 0; i < 10; i++) {
      const page = await client.listTools({ cursor }, { signal, timeout: 10000 })
      for (const tool of page.tools) {
        if (
          !toolName.safeParse(tool.name).success ||
          disabled_tools?.includes(tool.name) ||
          (enabled_tools && !enabled_tools.includes(tool.name))
        )
          continue
        tools.push({
          name: tool.name,
          description: tool.description?.slice(0, 3000),
          inputSchema: tool.inputSchema,
        })
      }
      cursor = page.nextCursor
      if (!cursor) break
    }
    return { client, tools }
  } catch {
    await client.close().catch(() => {})
    throw Error('MCP unavailable')
  }
}
export async function probeServer(server: Server) {
  const { client, tools } = await connect(server, AbortSignal.timeout(20000))
  try {
    return { id: server.id, revision: server.revision, tools: tools.map((t) => t.name) }
  } finally {
    await client.close()
  }
}

// Claude sees a per-turn SDK server, never the endpoint, credentials or unapproved tools.
// Recheck permissions at dispatch and after I/O, including when a file changed outside Egri.
export function networkBridge(grant: NetworkGrant, security: Security, signal: AbortSignal, limit: number) {
  const entries = grant.servers.map((g, i) => ({ ...g, alias: 'external' + (i + 1) }))
  const clients = new Map<string, Awaited<ReturnType<typeof connect>>>()
  const web = [...(grant.search ? ['WebSearch'] : []), ...(grant.fetch ? ['WebFetch'] : [])]
  const current = (g: (typeof entries)[number]) => {
    const server = localServers().get(g.id)
    return security.valid() && !signal.aborted && server?.revision === g.revision ? server : undefined
  }
  const active = () => security.valid() && !signal.aborted
  return {
    web,
    servers: entries.map((g) => g.alias),
    async permission(name: string, input: Record<string, unknown>) {
      const g = entries.find((g) => g.tools.some((t) => name === 'mcp__' + g.alias + '__' + t))
      if (!g && !web.includes(name)) return
      const safe = await safeContent(JSON.stringify(input))
      if (safe && name === 'WebFetch' && localPreflight() && active() && !(await publicPage(input.url))) {
        security.log('WebFetch', 'invalid')
        return { behavior: 'deny', message: '仅允许可解析的公网网页，不能访问本地、私有地址或自定义端口。' }
      }
      const permitted = safe && (g ? !!current(g) : active())
      security.log(g ? 'mcp' : name, permitted ? 'allowed' : safe ? 'revoked' : 'sensitive', g?.id)
      return permitted
        ? { behavior: 'allow', updatedInput: input }
        : { behavior: 'deny', message: '工具权限已失效或参数受保护。' }
    },
    async receive(request: {
      server_name: string
      message: {
        id?: string | number
        method: string
        params?: { name?: string; arguments?: Record<string, unknown> }
      }
    }) {
      const g = entries.find((g) => g.alias === request.server_name)
      const m = request.message
      if (m.id === undefined) return {}
      const rpc = { jsonrpc: '2.0', id: m.id }
      const error = { ...rpc, error: { code: -32603, message: 'MCP unavailable or not authorized' } }
      if (!g) return { mcp_response: error }
      const target = g.id + ':' + (m.params?.name ?? '')
      try {
        const server = current(g)
        if (!server) throw Error()
        let result: unknown
        if (m.method === 'initialize')
          result = {
            protocolVersion: '2025-11-25',
            capabilities: { tools: {} },
            serverInfo: { name: g.alias, version: '1' },
          }
        else if (m.method === 'ping') result = {}
        else if (m.method === 'tools/list') {
          let conn = clients.get(g.id)
          if (!conn) {
            conn = await connect(server, AbortSignal.any([signal, AbortSignal.timeout(20000)]))
            clients.set(g.id, conn)
          }
          const tools = conn.tools.filter((t) => g.tools.includes(t.name))
          if (!(await safeContent(JSON.stringify(tools))) || !current(g)) throw Error()
          result = { tools }
        } else if (m.method === 'tools/call') {
          const name = m.params?.name
          const args = m.params?.arguments ?? {}
          const conn = clients.get(g.id)
          if (
            !conn ||
            !name ||
            !g.tools.includes(name) ||
            !conn.tools.some((t) => t.name === name) ||
            !(await safeContent(JSON.stringify(args))) ||
            !current(g)
          )
            throw Error()
          const reply = await conn.client.callTool({ name, arguments: args }, undefined, {
            signal,
            timeout: 60000,
          })
          const content = Array.isArray(reply.content)
            ? reply.content
                .filter((t) => t.type === 'text')
                .map((t) => t.text)
                .join('\n')
            : ''
          if (!current(g)) throw Error()
          const output = content || (reply.structuredContent ? JSON.stringify(reply.structuredContent) : '')
          if (reply.isError || !output || output.length > 2_000_000 || !(await safeContent(output))) {
            security.log('mcp', reply.isError ? 'unavailable' : 'sensitive', target)
            return { mcp_response: error }
          }
          result = {
            content: [
              {
                type: 'text',
                text: output.length > limit ? output.slice(0, limit) + '\n[truncated]' : output,
              },
            ],
          }
          security.log('mcp', 'allowed', target)
        } else throw Error()
        if (!current(g)) throw Error()
        return { mcp_response: { ...rpc, result } }
      } catch {
        security.log('mcp', current(g) ? 'unavailable' : 'revoked', target)
        return { mcp_response: error }
      }
    },
    async close() {
      await Promise.allSettled(Array.from(clients.values(), (c) => c.client.close()))
    },
  }
}
