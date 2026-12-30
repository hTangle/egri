import assert from 'node:assert/strict'
import test from 'node:test'
import { hideLocalPaths, pathInPreview } from '../server/assistant-paths.ts'

test('助手保留项目引用和行号，引用更深的已登记项目时优先使用其名称', () => {
  const root = '/mnt/home/someone/my work'
  const project = root + '/sample.v2'
  const roots = [root, project]
  assert.equal(hideLocalPaths('$EGRI_PROJECT_2/lib/a.ts:10', roots), 'sample.v2/lib/a.ts:10')
  assert.equal(
    hideLocalPaths('见`' + project + '/lib/a.ts:15-19`，已核对。', roots),
    '见`sample.v2/lib/a.ts:15-19`，已核对。',
  )
  assert.equal(
    hideLocalPaths('[定义](file://' + encodeURI(project) + '/src/a.ts#L31)', roots),
    '定义（sample.v2/src/a.ts#L31）',
  )
  assert.equal(hideLocalPaths('vscode://file' + project + '/main.ts:10', roots), 'sample.v2/main.ts:10')
  assert.equal(hideLocalPaths(encodeURIComponent(project + '/main.ts:10'), roots), 'sample.v2/main.ts:10')
  assert.equal(
    hideLocalPaths('查 /srv/team/a+b.ts/src/a.ts:7', ['/srv/team/a+b.ts']),
    '查 a+b.ts/src/a.ts:7',
  )
  assert.ok(!hideLocalPaths('/home/someone/a.ts', ['/home/someone']).includes('someone'))
})
test('未知主目录、文件 URI、临时目录不能回显，普通网络链接和相对路径保持原样', () => {
  for (const value of [
    '/Users/someone/bin',
    '/home/someone/.config',
    '/mnt/home/someone/a',
    '/root/someone/a',
    '~/someone/script',
    '$HOME/someone',
    '/tmp/someone/review',
    '/private/var/folders/someone',
    'file:///opt/someone/a',
    'C:\\Users\\someone\\b.ts',
    '/Us\u200bers/someone/demo',
    '%2FUsers%2Fsomeone%2Fx',
    '/home/someone-other/file',
  ]) {
    const result = hideLocalPaths('结果：' + value + '。已检查。', ['/home/someone'])
    assert.doesNotMatch(result, /someone/)
    assert.match(result, /已检查/)
  }
  const publicRefs =
    '[代码](https://example.org/Users/a?target=a%20b) 和 repo/home/src.ts:7、/api/v1/check、src/tmp/test 及 A:B'
  assert.equal(hideLocalPaths(publicRefs + '，/home/someone/test'), publicRefs + '，〔本地路径已隐藏〕')
  assert.equal(pathInPreview('参考 repo/src/abc.ts:12'), false)
  assert.equal(pathInPreview('参考 `/U'), true)
})
