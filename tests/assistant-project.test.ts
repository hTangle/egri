import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, linkSync, mkdirSync, readFileSync, statSync, symlinkSync, unlinkSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { assistantReads } from '../server/assistant-reads.ts'
import { permits } from '../server/assistant-security.ts'
import { sandboxProgram } from '../server/assistant-query.ts'
import { projectToolNames } from '../server/project-tools.ts'
import { ReadViewCache } from '../server/assistant-view.ts'
import { codeProject } from './code-project.ts'

const sandbox = { skip: !sandboxProgram() }
const sample = 'npm' + '_' + 'abcdeF012'.repeat(4)
function setup(t: TestContext) {
  const p = codeProject()
  const views = new ReadViewCache()
  let active = true
  t.after(async () => {
    await views.close()
    p.dispose()
  })
  const reads = (roots = [p.directory], enabled = true) =>
    assistantReads(
      {
        roots,
        question: '',
        valid: () => active,
        views,
        permissions: {
          skills: false,
          dispatch: false,
          bash: enabled,
          environment: false,
          schedules: false,
        },
      },
      AbortSignal.timeout(30000),
      p.home,
      { directory: p.home, roots: [], env: {}, names: new Set() },
    )
  const tools = reads().tools
  const call = (name: string, args: object = {}) => tools.find((a) => a.schema.name === name)!.call(args)
  return {
    p,
    views,
    reads,
    call,
    revoke: () => {
      active = false
    },
  }
}
test('project tools are owner-only and bound to the read permission, project and current turn', async (t) => {
  const { p, reads, call, revoke } = setup(t)
  for (const name of projectToolNames) {
    assert.ok(permits('owner', name))
    for (const scope of ['group', 'member', 'scheduled', 'repository'] as const)
      assert.ok(!permits(scope, name))
  }
  assert.equal(reads([p.directory], false).tools.length, 0)
  for (const path of ['../dir', '/abs', 'src/.env', '.git/config', 'src/token.txt', 'config.local.ts'])
    await assert.rejects(call('file_read', { path }))
  for (const ref of ['--all', 'HEAD:src/x', '@{0}', 'ref..other', 'main\n--help'])
    await assert.rejects(call('git_show', { ref }))
  await assert.rejects(call('git_log', { command: 'ls' }))
  await assert.rejects(call('git_status', { project: 2 }))
  await assert.rejects(call('file_list', { repository: 'a/b' }))
  revoke()
  await assert.rejects(call('file_list'))
})
test(
  'Git reads separate index, working tree and pinned commits without modifying the index or executing drivers',
  sandbox,
  async (t) => {
    const { p, call, views } = setup(t)
    const path = p.path
    p.git('config', 'diff.fixture.textconv', 'false')
    p.put('.gitattributes', '*.ts diff=fixture')
    p.put('notes.txt', 'new file')
    const index = () => readFileSync(join(p.directory, '.git/index'))
    const before = index()
    assert.match(await call('git_status'), /MM src\/invoice.ts[\s\S]*\?\? notes.txt/)
    assert.match(await call('git_branch'), /refs\/heads/)
    assert.match(await call('git_log', { path }), /sample/)
    assert.match(await call('git_show'), /src\/invoice.ts/)
    assert.match(await call('git_show', { path, ref: p.sha, start: 2, end: 2 }), new RegExp(p.marker))
    assert.match(
      await call('git_blame', { path, start: 2, end: 2 }),
      new RegExp(p.sha.slice(0, 12) + ' 2:'),
    )
    assert.match(await call('git_diff'), /src\/invoice.ts/)
    assert.match(await call('git_diff', { path }), /STAGED[\s\S]*WORKTREE/)
    assert.match(await call('git_diff', { path, staged: true }), new RegExp(p.marker + '[\\s\\S]*STAGED'))
    assert.deepEqual(index(), before)
    const to = p.commit()
    assert.match(await call('git_diff', { path, from: p.sha, to }), /WORKTREE/)
    assert.equal(views.dir, undefined)
  },
)
test(
  'file access screens entire files, ignored paths, links, private subtrees and historical blobs',
  sandbox,
  async (t) => {
    const { p, call, reads, views } = setup(t)
    p.put('src/data.ts', 'keep hidden\n' + sample)
    p.put('report.pdf', 'keep hidden')
    p.commit()
    await assert.rejects(call('git_show', { path: 'report.pdf' }))
    p.put('src/data.ts', 'safe now')
    await assert.rejects(call('git_show', { path: 'src/data.ts', end: 1 }))
    await assert.rejects(call('git_blame', { path: 'src/data.ts' }))
    await assert.rejects(call('git_diff', { path: 'src/data.ts' }))
    p.put('src/data.ts', 'keep hidden\n' + sample)
    p.put('.gitignore', 'omit.ts\n')
    p.put('.git/info/exclude', 'extra.ts\n')
    p.put('.custom-excludes', 'hidden-by-config.ts\n')
    p.git('config', 'core.excludesFile', join(p.directory, '.custom-excludes'))
    p.put('hidden-by-config.ts', 'keep hidden')
    p.put('omit.ts', 'keep hidden')
    p.put('extra.ts', 'keep hidden')
    p.put('new.ts', 'keep hidden')
    symlinkSync('new.ts', join(p.directory, 'symlink.ts'))
    linkSync(join(p.directory, 'new.ts'), join(p.directory, 'hardlink.ts'))
    mkdirSync(join(p.directory, 'inner'))
    p.put('inner/.egri-private', '')
    p.put('inner/value.ts', 'keep hidden')
    for (const path of [
      'omit.ts',
      'extra.ts',
      'report.pdf',
      'new.ts',
      'symlink.ts',
      'hardlink.ts',
      'src/data.ts',
      'inner/value.ts',
    ])
      await assert.rejects(call('file_read', { path, end: 1 }))
    assert.doesNotMatch(await call('file_search', { text: 'keep' }), /hidden/)
    assert.doesNotMatch(await call('file_list'), /inner|omit|extra|link|hidden-by-config/)
    assert.doesNotMatch(await call('git_status'), /hidden-by-config/)
    await assert.rejects(call('file_read', { path: 'hidden-by-config.ts' }))
    assert.match(await call('file_search', { text: 'worktree' }), /invoice.ts:2:/)
    assert.match(await call('file_read', { path: p.path, start: 2, end: 2 }), /^2: .*WORKTREE.*$/)
    p.put(p.path, 'WORKTREE edit')
    assert.match(await call('file_read', { project: basename(p.directory), path: p.path }), /WORKTREE/)
    await assert.rejects(call('file_read', { project: p.directory, path: p.path }))
    assert.doesNotMatch(await call('file_read', { path: 'other.ts', view: { previous: [1] } }), /WORKTREE/)
    const workspace = reads([dirname(p.directory)])
    const tool = (name: string) => workspace.tools.find((a) => a.schema.name === name)!
    assert.match(await tool('file_list').call({}), /账单项目\/ \[Git\]/)
    assert.match(await tool('git_status').call({ repository: basename(p.directory) }), /invoice.ts/)
    assert.match(await tool('file_read').call({ path: '账单项目/' + p.path }), /WORKTREE/)
    assert.equal(views.dir, undefined)
    p.put('.egri-private', '')
    await assert.rejects(call('file_read', { path: p.path }))
    await assert.rejects(call('git_status'))
  },
)
test(
  'Bash view reuses only screened files within scope, refreshes edits and removes stale content',
  sandbox,
  async (t) => {
    const { p, call, views } = setup(t)
    const query = () =>
      call('readonly_bash', { paths: ['src'], command: 'ls -R; cat src/invoice.ts || true' })
    assert.doesNotMatch(await query(), /other.ts/)
    const file = join(views.dir!, '0', p.path)
    const stamp = statSync(file, { bigint: true })
    assert.match(await query(), /WORKTREE/)
    assert.equal(statSync(file, { bigint: true }).ctimeNs, stamp.ctimeNs)
    p.put(p.path, 'modified')
    assert.match(await query(), /modified/)
    p.put(p.path, sample)
    await query()
    assert.ok(!existsSync(file))
    p.put(p.path, 'restored')
    assert.match(await query(), /restored/)
    p.put('src/.egri-private', '')
    assert.doesNotMatch(await query(), /restored/)
    unlinkSync(join(p.directory, 'src/.egri-private'))
    assert.match(await query(), /restored/)
    unlinkSync(join(p.directory, p.path))
    await query()
    assert.ok(!existsSync(file))
    const tmp = views.dir!
    await views.close()
    assert.ok(!existsSync(tmp))
  },
)
