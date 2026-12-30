import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Platform } from '../shared.ts'
import type { Credentials } from './platforms.ts'

export type SavedConnection = {
  id: Platform
  revision: string
  bot?: string
  enabled: boolean
  sealed?: string
}

// An independent key keeps a copy of the database alone from exposing the
// application secrets. It is deliberately unrelated to any user's login key.
export class PlatformStorage {
  private file: string
  constructor(directory: string) {
    this.file = join(directory, 'platform.key')
  }
  seal(p: Platform, value: Credentials) {
    if (!existsSync(this.file)) writeFileSync(this.file, randomBytes(32), { mode: 0o600, flag: 'wx' })
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', readFileSync(this.file), iv)
    cipher.setAAD(Buffer.from(p))
    const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')
  }
  read(p: Platform, sealed: string): Credentials {
    const raw = Buffer.from(sealed, 'base64')
    const decipher = createDecipheriv('aes-256-gcm', readFileSync(this.file), raw.subarray(0, 12))
    decipher.setAAD(Buffer.from(p))
    decipher.setAuthTag(raw.subarray(12, 28))
    return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8'))
  }
}

export function fromEnvironment(env: NodeJS.ProcessEnv, p: Platform): Credentials | undefined {
  if (p !== 'feishu') return
  const { FEISHU_APP_ID: identity, FEISHU_APP_SECRET: secret } = env
  if (identity && secret) return { identity, secret }
}
