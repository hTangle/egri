import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
  createHash,
} from 'node:crypto'
import type { Readable } from 'node:stream'
import { z } from 'zod'
import { shareableText } from '../runtime/steps.ts'

export const version = 1
export const heartbeat = 10000
export const token = () => randomBytes(32).toString('hex')
export const digest = (v: string) => createHash('sha256').update(v).digest('hex')
export const identity = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return {
    private: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    public: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
  }
}
export type Identity = ReturnType<typeof identity>
export function proof(key: Identity, value: unknown) {
  return sign(null, Buffer.from(JSON.stringify(value)), createPrivateKey(key.private)).toString('base64')
}
export function verified(key: string, value: unknown, sig: string) {
  const bytes = Buffer.from(key, 'base64')
  const pub = createPublicKey({ key: bytes, format: 'der', type: 'spki' })
  return (
    pub.asymmetricKeyType === 'ed25519' &&
    pub.export({ format: 'der', type: 'spki' }).toString('base64') === key &&
    verify(null, Buffer.from(JSON.stringify(value)), pub, Buffer.from(sig, 'base64'))
  )
}
export const keyId = z.string().regex(/^[a-f0-9]{64}$/)
export const deviceName = z
  .string()
  .trim()
  .min(1)
  .max(48)
  .refine((s) => safe(s) && !/[/\\]/.test(s))
function safe(s: string) {
  return !/[\x00-\x1f\x7f]/.test(s) && shareableText('', s)
}
export function safeTitle(s: string) {
  return s.trim() && safe(s) && !/\/(?:Users|home|private|tmp|var|data\d+)\//i.test(s)
    ? s.trim().slice(0, 120)
    : '未共享标题'
}
const agent = z.enum(['claude', 'codex', 'opencode'])
export const project = z.strictObject({
  id: keyId,
  name: deviceName,
  access: z.enum(['view', 'execute']).optional(),
})
export type Project = z.infer<typeof project>
export const meta = z.strictObject({
  name: deviceName,
  os: z.enum(['darwin', 'linux']),
  agents: z.array(agent).max(3),
  projects: z.array(project).max(100),
})
export type Meta = z.infer<typeof meta>
export const hello = z.strictObject({
  type: z.literal('hello'),
  v: z.literal(version),
  key: z.string().length(60),
  challenge: keyId,
  pair: z.boolean(),
  meta,
  signature: z.string().length(88),
})
export const greeting = z.strictObject({ v: z.literal(version), nonce: keyId, key: z.string().length(60) })
export const permit = z.strictObject({
  type: z.literal('grant'),
  ids: z.array(keyId).max(100),
  revision: z.number().int().positive(),
  signature: z.string().length(88),
})
export const summary = z.strictObject({
  id: keyId,
  project: keyId,
  title: z.string().min(1).max(120),
  agent,
  updated: z.number().int().min(0).max(8640000000000000),
  archived: z.boolean(),
  awaitingAnswer: z.boolean().optional(),
  state: z.enum(['idle', 'pending', 'running', 'paused']),
})
export type Summary = z.infer<typeof summary>
export const update = z.strictObject({
  type: z.literal('index'),
  revision: z.number().int().positive(),
  visible: z.array(keyId).max(100),
  sessions: z.array(summary).max(5000),
})
export type IndexUpdate = z.infer<typeof update>
export const ping = z.strictObject({ type: z.literal('ping'), revision: z.number().int().positive() })
export const codeFor = (nonce: string, key: string) =>
  digest(nonce + key)
    .slice(0, 8)
    .toUpperCase()
export function frames(stream: Readable, accept: (v: unknown) => void, fail: () => void) {
  let pending = '',
    closed = false
  stream.setEncoding('utf8')
  stream.on('data', (chunk: string) => {
    if (closed) return
    try {
      pending += chunk
      if (pending.length > 3 * 1024 * 1024) throw Error('目录过大')
      const parts = pending.split('\n')
      pending = parts.pop()!
      for (const line of parts) accept(JSON.parse(line))
    } catch {
      closed = true
      fail()
    }
  })
}
