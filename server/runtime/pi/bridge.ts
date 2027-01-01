import { mkdtempSync, lstatSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { validBotModel } from '../../model-id.ts'
import { obj } from '../protocol.ts'
import type { Frame } from '../protocol.ts'

const count = z.int().nonnegative()
const record = z.object({
  id: z.string().min(1).max(160),
  usage: z.object({ input: count, output: count, cacheRead: count, cacheWrite: count }).optional(),
  context: count.optional(),
  limit: count.optional(),
  model: z.string().max(160).refine(validBotModel).optional().catch(undefined),
})

// A fresh directory per invocation prevents a resumed session from reusing an
// earlier handshake or counting earlier messages. No prompts or tool inputs.
export function openPiGuard() {
  const dir = mkdtempSync(join(tmpdir(), 'egri-pi-turn-'))
  const file = join(dir, 'status')
  let session: string | undefined
  function read() {
    try {
      const stat = lstatSync(file)
      if (!stat.isFile() || stat.size > 2048) return
      return record.parse(JSON.parse(readFileSync(file, 'utf8')))
    } catch {
      return undefined
    }
  }
  return {
    env: {
      PI_ACP_PI_COMMAND: fileURLToPath(new URL('./launch.sh', import.meta.url)),
      EGRI_PI_EXTENSION: fileURLToPath(
        new URL(import.meta.url.endsWith('.ts') ? './extension.ts' : './extension.js', import.meta.url),
      ),
      EGRI_PI_STATUS: file,
    },
    verify(id: string) {
      if (!id || read()?.id !== id) return false
      session = id
      return true
    },
    usage() {
      const s = read()
      if (!session || s?.id !== session || !s.usage) return
      const { input, output, cacheRead, cacheWrite } = s.usage
      const total = input + cacheRead + cacheWrite
      if (!Number.isSafeInteger(total)) return
      return {
        input: total,
        output,
        cacheRead,
        cacheWrite,
        context: s.context,
        limit: s.limit,
        pluginModel: s.model,
      }
    },
    close() {
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
export type PiGuard = ReturnType<typeof openPiGuard>

export function piTool(raw: Frame) {
  if (raw.method !== 'confirm' || raw.title !== 'Egri Pi' || typeof raw.message !== 'string') return
  try {
    const { toolCallId, toolName, input } = obj(JSON.parse(raw.message))
    if (typeof toolCallId !== 'string' || !toolCallId || toolCallId.length > 512) return
    if (toolName !== 'write' && toolName !== 'edit' && toolName !== 'bash') return
    if (!Object.keys(obj(input)).length) return
    return { toolCallId, toolName, input: obj(input) }
  } catch {
    return undefined
  }
}
