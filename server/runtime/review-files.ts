import { safeContent } from '../assistant-content.ts'
import { createHash } from 'node:crypto'
import { mapChanges } from './review-map.ts'
import { reviewLocations } from './review-evidence.ts'
import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { isUtf8 } from 'node:buffer'
import { redactText } from '../assistant-query.ts'
import type { ReviewMaterial } from './review-brief.ts'
import type { ReviewReader } from './review-git.ts'

const maxFile = 8 * 1024 * 1024
const privateName =
  /^(?:\.git|\.env(?:\..*)?|\.netrc|\.npmrc|\.ssh|\.aws|\.kube|\.claude|\.opencode|\.codex|node_modules|auth\.json|credentials(?:\..*)?|id_(?:rsa|ed25519|ecdsa)|.*\.(?:pem|p12|pfx|key|jks)|(?:claude|agents|opencode)\.md)$/i
export function readableName(path: string) {
  return (
    path.length <= 1500 &&
    !/[\p{Cc}\p{Cf}\\\ufffd]/u.test(path) &&
    path.split('/').every((name) => name && name !== '.' && name !== '..' && !privateName.test(name))
  )
}
async function write(dir: string, path: string, text: string) {
  const to = join(dir, path)
  await mkdir(dirname(to), { recursive: true })
  await writeFile(to, text, { mode: 0o400, flag: 'wx' })
}

async function localFile(root: string, path: string) {
  const target = join(root, path)
  const info = await lstat(target).catch(() => undefined)
  if (!info?.isFile() || info.size > maxFile || info.nlink > 1 || (await realpath(target)) !== target)
    return
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const current = await file.stat()
    if (!current.isFile() || info.dev !== current.dev || info.ino !== current.ino || current.size > maxFile)
      return
    return await file.readFile()
  } finally {
    await file.close()
  }
}

async function sources(
  read: ReviewReader,
  dir: string,
  revision: string,
  root: string | undefined,
  signal: AbortSignal,
) {
  let bytes = 0,
    count = 0,
    hidden = 0,
    redacted = 0
  const digest = createHash('sha256').update(revision)
  const manifest: string[] = []
  const submodules: string[] = []
  async function save(path: string, b?: Buffer) {
    signal.throwIfAborted()
    if (!b || b.includes(0) || !isUtf8(b)) {
      hidden++
      return
    }
    bytes += b.length
    if (bytes > 512 * 1024 * 1024 || ++count > 100000) throw Error('review too large')
    const text = redactText(b.toString())
    if (!(await safeContent(text))) {
      hidden++
      return
    }
    if (text.includes('[疑似凭据已隐藏]') || text.includes('结果含私钥')) redacted++
    digest.update(path).update('\0').update(text).update('\0')
    await write(dir, 'source/' + path, text)
    let lines = text && !text.endsWith('\n') ? 1 : 0
    for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) lines++
    manifest.push(path + '\t' + lines)
  }
  if (root) {
    const files = (await read.git('ls-files', '-z', '--cached', '--others', '--exclude-standard'))
      .split('\0')
      .filter(Boolean)
    for (const path of new Set(files)) {
      signal.throwIfAborted()
      if (!readableName(path)) {
        hidden++
        continue
      }
      await save(path, await localFile(root, path))
    }
  } else {
    const tree = (await read.git('ls-tree', '-r', '-l', '-z', revision)).split('\0')
    let group: { path: string; id: string }[] = [],
      size = 0
    const flush = async () => {
      if (!group.length) return
      const blobs = await read.objects(group.map((g) => g.id))
      for (const [i, item] of group.entries()) await save(item.path, blobs[i])
      group = []
      size = 0
    }
    for (const entry of tree) {
      if (!entry) continue
      // Gitlinks are references to other repositories. Never read their URLs or fetch them.
      const gitlink = entry.match(/^160000 commit [a-f0-9]{40,64} +-\t(.+)$/u)
      if (gitlink && readableName(gitlink[1]) && redactText(gitlink[1]) === gitlink[1])
        submodules.push(gitlink[1])
      const match = entry.match(/^100(?:644|755) blob ([a-f0-9]{40,64}) +(\d+)\t(.+)$/u)
      if (!match || Number(match[2]) > maxFile || !readableName(match[3])) {
        hidden++
        continue
      }
      if (size + Number(match[2]) > maxFile || group.length >= 400) await flush()
      size += Number(match[2])
      group.push({ path: match[3], id: match[1] })
    }
    await flush()
  }
  await write(dir, 'FILES.txt', manifest.join('\n'))
  const summary = 'source/ 可检索文本 ' + count + ' 个，跳过 ' + hidden + ' 个，脱敏 ' + redacted + ' 个。'
  if (submodules.length) await write(dir, 'SUBMODULES.txt', submodules.join('\n'))
  return { summary, submodules, fingerprint: digest.digest('hex') }
}

export async function reviewFiles(
  read: ReviewReader,
  dir: string,
  base: string,
  head: string,
  root: string | undefined,
  signal: AbortSignal,
  inlineBytes = 0,
  sourceOnly = false,
): Promise<ReviewMaterial> {
  if (sourceOnly) {
    if (root || base !== head) throw Error('invalid source scope')
    const { summary, fingerprint } = await sources(read, dir, head, undefined, signal)
    await write(dir, 'INDEX.md', head + ' · ' + summary + '\nFILES.txt 为源码清单。')
    return { fingerprint, summary: head + ' · ' + summary }
  }
  const revisions = root ? [base] : [base, head]
  const args = [
    'diff',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    '--ignore-submodules=all',
  ]
  const paths = (await read.git(...args, '--name-only', '-z', ...revisions, '--'))
    .split('\0')
    .filter(Boolean)
  const safe = paths.filter((path) => readableName(path) && redactText(path) === path)
  let withheld = 0
  if (!safe.length) throw Error('no visible changes')
  const index: string[] = []
  const maps: string[] = []
  // Git paths in the diff are repo-relative, but tool calls start one level above.
  const prefix = /^repo-[1-9]\d*$/.test(basename(dir)) ? basename(dir) + '/' : ''
  const hunks: [string, number, number][] = []
  let total = 0
  const isMr = inlineBytes > 0
  let patch: string | undefined = isMr ? '' : undefined
  for (let i = 0; i < safe.length; i += 32) {
    const chunk = safe.slice(i, i + 32)
    const raw = await read.git(...args, '--unified=12', ...revisions, '--', ...chunk)
    // One file with a private key must not suppress all of its neighbors.
    // Split only raw Git section boundaries (content lines have a prefix).
    // Omit the entire affected file, including hunks preceding the key.
    const visible: string[] = []
    for (const section of raw.split(/(?=^diff --git )/m)) {
      const clean = redactText(section)
      if (!clean.startsWith('diff --git ') || !(await safeContent(clean))) {
        if (section) withheld++
        continue
      }
      visible.push(clean)
    }
    const text = visible.join('')
    if (!text.includes('\n@@ ')) continue
    if ((total += text.length) > 128 * 1024 * 1024) throw Error('diff too large')
    const name = 'diff/' + String(index.length + 1).padStart(4, '0') + '.patch'
    await write(dir, name, text)
    if (patch !== undefined) {
      inlineBytes -= Buffer.byteLength(text)
      patch = inlineBytes >= 0 ? patch + text : undefined
    }
    const allowed = new Set(chunk)
    const locations = reviewLocations(text, allowed)
    if (isMr && (patch === undefined || i + chunk.length < safe.length)) {
      const map = mapChanges(text, name, allowed)
      await write(dir, map.path, map.text)
      maps.push([prefix + map.path + ' | ' + prefix + name, ...map.ranges].join('\n'))
    }
    if (patch !== undefined) hunks.push(...locations)
    const ranges = new Map<string, string[]>()
    for (const [file, start, count] of locations) {
      if (!ranges.has(file)) ranges.set(file, [])
      ranges.get(file)!.push(count === 1 ? String(start) : start + '-' + (start + count - 1))
    }
    index.push(
      name +
        ' · ' +
        text.split('\n').length +
        ' 行 · ' +
        JSON.stringify(chunk.map((file) => [file, ranges.get(file)?.join(',') ?? ''])),
    )
  }
  if (!index.length) throw Error('no readable diff')
  const ranges = patch === undefined && maps.length ? maps.join('\n') : undefined
  if (ranges) await write(dir, 'RANGES.tsv', ranges)
  const { summary, submodules, fingerprint } = await sources(read, dir, head, root, signal)
  const omitted = withheld
    ? ' 另有 ' + withheld + ' 个文件的差异整体隐藏，不得据此断言这些文件无改动。'
    : ''
  const log = await read.git('log', '-32', '--format=%h %cs %s', head, '--')
  const history = redactText(log)
  await write(dir, 'history.txt', (await safeContent(history)) ? history : '[hidden]')
  await write(
    dir,
    'INDEX.md',
    [
      base + ' → ' + (root ? '工作区' : head),
      summary,
      ...(submodules.length ? ['SUBMODULES.txt 列出未授权拉取的独立子模块。源码不在本次目录中。'] : []),
      'history.txt 最近提交。差异可能隐藏凭据行。' + omitted,
      '索引为 [文件, 新版区块行号（含上下文）]。空行号表示无可定位区块。按需读取 source 下对应文件，跳过已确认的内容。',
      ...index,
    ].join('\n'),
  )
  return {
    fingerprint: base + ':' + fingerprint,
    summary:
      summary + ' 变更路径 ' + paths.length + ' 个，可读文本差异 ' + index.length + ' 份。' + omitted,
    patch,
    ...(ranges ? { ranges } : {}),
    ...(submodules.length ? { unavailableSubmodules: submodules } : {}),
    ...(patch && hunks.length ? { locations: hunks } : {}),
  }
}
