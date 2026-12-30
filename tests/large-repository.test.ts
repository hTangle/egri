import { test } from 'node:test'
import assert from 'node:assert/strict'
import { codeProject } from './code-project.ts'
import { repositorySearch } from '../server/code/repository-search.ts'

test('大量引用、示例和同名测试文件不会挤掉后部真实定义，排除目录仍然生效', async (t) => {
  const p = codeProject()
  t.after(p.dispose)
  for (let i = 0; i < 100; i++) {
    p.put('src/client' + i + '.ts', 'export const answer = calculateBasketAmount(value)')
    p.put(
      'src/calculateBasketAmount' + i + '.test.ts',
      'export function calculateBasketAmount(value){return 0}',
    )
  }
  p.put('src/z.ts', 'export function calculateBasketAmount(value){return value * 987}')
  const commit = p.commit()
  const repo = { commit, directory: p.directory, members: [], groups: [], name: 'demo', visible: true }
  const signal = new AbortController().signal
  const found = await repositorySearch(repo, 'calculateBasketAmount', signal)
  assert.equal(found[0].path, 'src/z.ts')
  assert.match(found[0].text, /987/)
  assert.deepEqual(
    await repositorySearch(repo, 'calculateBasketAmount', signal, undefined, [p.directory + '/src']),
    [],
  )
})
