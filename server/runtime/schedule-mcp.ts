import { createServer, type Socket } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  serviceName,
  toolDescription,
  toolInput,
  toolName,
  toolSchema,
  type ScheduleTool,
} from './schedule-tool.ts'
import { obj, type Frame } from './protocol.ts'

function result(tool: ScheduleTool, args: unknown) {
  const reply = tool.call(args)
  return { content: [{ type: 'text' as const, text: reply.text }], isError: reply.error ?? false }
}

// Personal assistants manage schedules through Skill, separately from external MCP tools.
export function claudeSchedule(tool: ScheduleTool, write: (frame: Frame) => void) {
  const key = randomUUID()
  return {
    init() {
      write({
        type: 'control_request',
        request_id: key,
        request: { subtype: 'initialize', sdkMcpServers: [serviceName] },
      })
    },
    receive(frame: Frame) {
      if (frame.type === 'control_response' && obj(frame.response).request_id === key) return true
      const request = obj(frame.request)
      if (
        frame.type !== 'control_request' ||
        request.subtype !== 'mcp_message' ||
        request.server_name !== serviceName
      )
        return false
      const m = obj(request.message),
        params = obj(m.params)
      let response: Frame = {}
      if (m.id !== undefined) {
        const rpc: Frame = { jsonrpc: '2.0', id: m.id }
        if (m.method === 'initialize')
          rpc.result = {
            protocolVersion: params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: serviceName, version: '1.0.0' },
          }
        else if (m.method === 'tools/list') rpc.result = { tools: [toolSchema] }
        else if (m.method === 'tools/call' && params.name === toolName)
          rpc.result = result(tool, params.arguments)
        else if (m.method === 'ping') rpc.result = {}
        else rpc.error = { code: -32601, message: 'Unsupported tool request' }
        response = { mcp_response: rpc }
      }
      write({
        type: 'control_response',
        response: { subtype: 'success', request_id: frame.request_id, response },
      })
      return true
    },
  }
}
export const allowedTool = 'mcp__' + serviceName + '__' + toolName

// Codex and ACP spawn a minimal stdio client. No HTTP listener or shared
// credential. The private Unix socket exists only for this live turn.
export async function openScheduleMcp(tool: ScheduleTool) {
  const dir = await mkdtemp(join(tmpdir(), 'egri-mcp-'))
  const path = join(dir, 'tool.sock')
  const sockets = new Set<Socket>()
  const listener = createServer((socket) => {
    sockets.add(socket)
    const server = new McpServer({ name: serviceName, version: '1.0.0' })
    server.registerTool(toolName, { description: toolDescription, inputSchema: toolInput }, (args) =>
      result(tool, args),
    )
    socket.on('error', () => socket.destroy())
    socket.once('close', () => {
      sockets.delete(socket)
      void server.close().catch(() => {})
    })
    void server
      .connect(new StdioServerTransport(socket, socket, { maxBufferSize: 262144 }))
      .catch(() => socket.destroy())
  })
  async function close() {
    for (const socket of sockets) socket.destroy()
    if (listener.listening) await new Promise<void>((resolve) => listener.close(() => resolve()))
    await rm(dir, { recursive: true, force: true })
  }
  try {
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject)
      listener.listen(path, () => resolve())
    })
    return {
      close,
      config: {
        name: serviceName,
        command: process.execPath,
        args: [
          fileURLToPath(
            new URL(
              import.meta.url.endsWith('.ts') ? './schedule-stdio.ts' : './schedule-stdio.js',
              import.meta.url,
            ),
          ),
          path,
        ],
      },
    }
  } catch (err) {
    await close()
    throw err
  }
}
