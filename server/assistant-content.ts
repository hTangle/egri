import { lintSource } from '@secretlint/core'
import { presetRecommend } from '@secretlint/core/builtin/recommend'
import { createHash } from 'node:crypto'
import { lstat, open, realpath } from 'node:fs/promises'
import { constants, lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

// Fixed in-memory rules. No config, plugins, ignore files or network from the subject repository.
const config = { rules: [{ id: 'recommended', rule: presetRecommend }] }
const clean = new Set<string>()
const literal =
  /(?:password|passwd|secret|access[_-]?key|api[_-]?key|private[_-]?key|auth[_-]?token|token)["']?\s*[:=]\s*["'\x60][^"'\x60\n]{6,}|(?:^|[\s"'])[\w-]*(?:password|passwd|secret|api[_-]?key|access[_-]?key|token)\s*[:=]\s*[\w+/.-]{8,}(?=\s|$)|:\/\/[^/\s:@]+:[^/\s@]+@|\b(?:bearer|basic)\s+[\w.+/-]{10,}|-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:sk|gh[pousr]|github_pat|xox[bpa])[_-][\w-]{16,}/im

export async function safeContent(content: string): Promise<boolean> {
  if (content.includes('\0') || literal.test(content.replaceAll('\\"', '"'))) return false
  const key = createHash('sha256').update(content).digest('hex')
  if (clean.has(key)) return true
  try {
    const result = await lintSource({
      source: { content, contentType: 'text', filePath: '/input.txt' },
      options: { config, maskSecrets: true, noPhysicFilePath: true },
    })
    if (result.messages.length) return false
    if (clean.size >= 8192) clean.delete(clean.values().next().value!)
    clean.add(key)
    return true
  } catch {
    // Never log the detector's exception, which can contain matching bytes.
    return false
  }
}

const privateName =
  /^(?:\.|ssh$|kubeconfig|netrc$|vault(?:[._-]|$)|secrets?(?:[._-]|$)|credentials?(?:[._-]|$)|id_(?:rsa|dsa|ecdsa|ed25519)|private[-_]?key|auth\.json$|(?:application|settings|config)[.-](?:prod(?:uction)?|local|private)(?:[.-]|$)|(?:service[-_]?account|client[-_]?secret)(?:[.-]|$))|(?:^|[._-])(?:passwords?|credentials?|secrets?|tokens?|keytab|keystore|tfstate|dump|bak|log|env)(?:[._-]|$)|\.(?:der|pem|key|pfx|p12|jks|kdbx|crt|cer|db|sqlite3?)(?:$|[-.])/i

// Reject non-source formats even if a particular file decodes as UTF-8.
export function textFileName(path: string) {
  return !/\.(?:zip|gz|tar|png|webp|pdf|jpe?g|gif|woff2?|mp[34]|exe|wasm)$/i.test(path)
}

export function publicName(path: string) {
  return !literal.test(path) && path.split('/').every((name) => name && !privateName.test(name))
}

// A local veto always wins over inherited visibility, including for nested projects.
// Test the marker itself, without following it, so even a broken symlink opts out.
export function admissible(directory: string, skill = false, environmentSkill?: string) {
  // Only the configured environment adapter may have "env" in its exact
  // installed skill ID. Never relax the file filter for the project or Bash.
  const name = basename(directory)
  const checkedName =
    skill && environmentSkill === name ? name.replace(/(^|[-_])env(?=[-_]|$)/g, '$1environment') : name
  try {
    const home = homedir()
    if (
      directory === '/' ||
      dirname(directory) === '/' ||
      resolve(directory) !== directory ||
      realpathSync(directory) !== directory ||
      home === directory ||
      home.startsWith(directory + '/') ||
      !publicName(checkedName)
    )
      return false
    for (let current = directory; current !== '/'; current = dirname(current)) {
      if (lstatSync(join(current, '.egri-private'), { throwIfNoEntry: false })) return false
      if (
        !skill &&
        current !== home &&
        (current.startsWith(home + '/') || !directory.startsWith(home + '/')) &&
        privateName.test(basename(current))
      )
        return false
    }
    return true
  } catch {
    return false
  }
}

export async function readSnapshot(path: string, maxFile = 1024 * 1024) {
  const before = await lstat(path)
  if (!before.isFile() || before.nlink !== 1 || before.size > maxFile || (await realpath(path)) !== path)
    return
  const fd = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  try {
    const st = await fd.stat()
    if (
      !st.isFile() ||
      st.dev !== before.dev ||
      st.ino !== before.ino ||
      st.size !== before.size ||
      st.nlink !== 1 ||
      (await realpath(path)) !== path
    )
      return
    const bytes = Buffer.alloc(st.size + 1)
    if ((await fd.read(bytes)).bytesRead !== st.size) return
    const text = new TextDecoder('utf8', { fatal: true }).decode(bytes.subarray(0, st.size))
    if (!text.includes('\0')) return text
  } finally {
    await fd.close()
  }
}

// A sensitive older message must not permanently poison a conversation. Only
// drop prior rows of known envelopes. Never rewrite the current instruction.
export async function screenedPrompt(prompt: string) {
  if (await safeContent(prompt)) return prompt
  try {
    const data = JSON.parse(prompt)
    const array = Array.isArray(data)
    if (array ? data.at(-1)?.role !== 'user' : typeof data?.question !== 'string') return
    const history = array ? data.slice(0, -1) : data.history
    if (!Array.isArray(history) || !history.length) return
    const kept = []
    for (const row of history) if (await safeContent(JSON.stringify(row))) kept.push(row)
    const result = JSON.stringify(array ? [...kept, data.at(-1)] : { ...data, history: kept })
    if (await safeContent(result)) return result
  } catch {
    // An unsafe plain prompt has no separate history to remove.
  }
}
