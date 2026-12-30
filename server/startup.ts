import { z } from 'zod'

export const loginToken = z.string().trim().max(300)

// Never replace the stored admin digest with a key the login endpoint cannot accept.
export function adminKey(value: string | undefined, source: string) {
  const parsed = loginToken.safeParse(value)
  if (!parsed.success || parsed.data !== value || parsed.data.length < 32)
    throw Error('请检查 ' + source + ' 中的 ADMIN_KEY，长度应为 32 到 300 位，首尾不能有空白字符')
  return parsed.data
}

export function teamModel({ MODEL_URL, MODEL_NAME, MODEL_KEY }: NodeJS.ProcessEnv) {
  if (MODEL_URL && MODEL_NAME) return { name: MODEL_NAME, url: MODEL_URL, token: MODEL_KEY || '' }
  if (MODEL_URL || MODEL_NAME || MODEL_KEY)
    console.warn('团队对话模型未启用，请同时设置 MODEL_URL 与 MODEL_NAME。')
}

export function serverAddress(env: NodeJS.ProcessEnv, demo: boolean) {
  const port = Number(env.PORT || 3000)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error('PORT 端口无效')
  // The demo grants every visitor an administrator session.
  return { host: demo ? '127.0.0.1' : env.HOST || '127.0.0.1', port }
}
