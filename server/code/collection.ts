import { safeContent, publicName, admissible } from '../assistant-content.ts'
import { dirname, join } from 'node:path'
import { existsSync } from 'node:fs'
import { codeLimits } from '../../shared.ts'
import type { CodeCatalog, CodeScope } from '../../shared.ts'
import { ensure } from '../hub.ts'
import { gitRead, gitRoot, visiblePath } from '../runtime/repository.ts'

const sourceFile =
  /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|kts|swift|scala|c|cpp|cc|h|hpp|cs|php|dart|vue|svelte|html?|css|scss|sql|lua|sh|md|mdx|rst|graphql|proto)$/i
const privateText =
  /(?:api[_-]?key|password|secret|token|authorization|private[_-]?key)["']?\s*[:=]\s*["'`][^"'`\n]{6,}|bearer\s+[a-z0-9._-]{10,}|-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:sk|ghp|github_pat)[_-][\w-]{16,}/i
const objectID = /^(?:[a-f\d]{40}|[a-f\d]{64})$/
type Entry = { path: string; bytes: number; oid: string }
export type Document = { path: string; lines: string[] }

async function head(directory: string) {
  const sha = (await gitRead(directory, ['rev-parse', '--verify', 'HEAD^{commit}']).catch(() => '')).trim()
  ensure(objectID.test(sha), '请先在项目中创建一次 Git 提交', 409)
  return sha
}

export async function tree(directory: string, commit: string, paths: string[] = []) {
  ensure(objectID.test(commit), '提交版本无效', 400)
  ensure(paths.every(visiblePath), '所选路径无效', 403)
  const raw = await gitRead(directory, ['ls-tree', '-rl', '-z', commit, '--', ...paths], 12 * 1024 * 1024)
  const files = new Map<string, Entry>()
  for (const row of raw.split('\0')) {
    // Only regular blobs in the selected commit. Never dereference symlinks or submodules.
    const match = row.match(/^100(?:644|755) blob ([0-9a-f]+)\s+(\d+)\t(.+)$/u)
    if (!match) continue
    const [, oid, size, path] = match
    const bytes = Number(size)
    if (
      !objectID.test(oid) ||
      !visiblePath(path) ||
      !publicName(path) ||
      path.length > 320 ||
      !sourceFile.test(path) ||
      /(?:\.min\.[jt]s|\.min\.css|\.generated\.\w+)$/i.test(path) ||
      !bytes ||
      bytes > codeLimits.fileBytes
    )
      continue
    files.set(path, { path, bytes, oid })
  }
  return files
}

export async function readDocument(directory: string, { path, oid }: Entry): Promise<Document> {
  let parent = dirname(join(directory, path))
  while (parent.startsWith(directory + '/') && !existsSync(parent)) parent = dirname(parent)
  ensure(publicName(path) && admissible(directory) && admissible(parent), '此文件不允许共享', 403)
  const body = await gitRead(directory, ['cat-file', 'blob', oid], codeLimits.fileBytes)
  ensure(
    !privateText.test(body) && (await safeContent(body)),
    '文件可能含有凭据，请移除后再授权 · ' + path,
    403,
  )
  const lines = body.replace(/\r\n?/g, '\n').split('\n')
  if (lines.at(-1) === '') lines.pop()
  ensure(
    lines.length <= 8000 && lines.every((line) => line.length <= 2000),
    '文件过长或包含压缩内容 · ' + path,
    413,
  )
  return { path, lines }
}

export async function catalog(directory: string): Promise<CodeCatalog> {
  await gitRoot(directory)
  const commit = await head(directory)
  const files = await tree(directory, commit)
  return { commit, entries: [...files.values()].map(({ path, bytes }) => ({ path, bytes })) }
}

export async function documents(scope: CodeScope, authorizing = false): Promise<Document[]> {
  const { directory, commit, paths } = scope
  ensure(
    paths.length && paths.length <= codeLimits.files && new Set(paths).size === paths.length,
    '请选择不重复的代码文件',
  )
  await gitRoot(directory)
  if (authorizing) ensure((await head(directory)) === commit, '项目版本已变化，请刷新清单后重新选择', 409)
  const files = await tree(directory, commit, paths)
  const selected = paths.map((path) => {
    const f = files.get(path)
    ensure(f, '所选文件不在允许的代码清单内，请刷新后重选', 403)
    return f
  })
  ensure(selected.reduce((v, f) => v + f.bytes, 0) <= codeLimits.bytes, '选中文件总量不能超过 1 MiB', 413)
  const result: Document[] = []
  for (let i = 0; i < selected.length; i += 4) {
    const chunk = await Promise.all(selected.slice(i, i + 4).map((file) => readDocument(directory, file)))
    result.push(...chunk)
  }
  if (authorizing) ensure((await head(directory)) === commit, '项目版本已变化，请刷新清单后重新选择', 409)
  return result
}
